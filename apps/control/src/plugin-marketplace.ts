import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { ContainedDirectory, ContainedFileError } from "./contained-directory.ts";
import type {
  PluginInstallSource,
  PluginPermissionTier,
  PluginStateStore,
} from "./plugin-state-store.ts";
import type { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { disconnectPortableMcpOAuth } from "./portable-mcp-oauth.ts";
import { resolvePortableMcpTarget } from "./portable-mcp-target.ts";
import { manifestPaths } from "./portable-plugins-schema.ts";
import { discoverPortablePluginPackages, readPortablePluginManifest } from "./portable-plugins.ts";

export class PluginMarketplaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginMarketplaceError";
  }
}

const marketplacePluginSourceSchema = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("local"),
    path: z.string().trim().min(1),
  }),
  z.strictObject({
    source: z.literal("github"),
    repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    ref: z.string().trim().min(1).max(128).optional(),
    path: z.string().trim().min(1).optional(),
  }),
  z.strictObject({
    source: z.literal("archive"),
    url: z.url({ protocol: /^https$/ }),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
]);

export const marketplacePluginEntrySchema = z.object({
  name: z.string().regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/),
  description: z.string().optional(),
  version: z.string().optional(),
  category: z.string().optional(),
  source: marketplacePluginSourceSchema,
  policy: z
    .object({
      installation: z.string().optional(),
      authentication: z.string().optional(),
    })
    .optional(),
});
export type MarketplacePluginEntry = z.infer<typeof marketplacePluginEntrySchema>;

export const marketplaceCatalogSchema = z.object({
  name: z.string().trim().min(1),
  interface: z
    .object({
      displayName: z.string().trim().min(1).optional(),
    })
    .optional(),
  plugins: z.array(marketplacePluginEntrySchema),
});
export type MarketplaceCatalog = z.infer<typeof marketplaceCatalogSchema>;

const ALLOWED_ARCHIVE_FILES = [
  /^plugin\.json$/,
  /^\.(?:codex|cursor|claude)-plugin\/plugin\.json$/,
  /^\.?mcp\.json$/,
  /^skills\/[a-z0-9][a-z0-9-]{0,63}\/SKILL\.md$/,
  /^skills\/[a-z0-9][a-z0-9-]{0,63}\/references\/[^/.][^/]*\.(?:md|txt|json)$/i,
  /^commands\/(?:[^/.][^/]*\/)*[^/.][^/]*\.(?:md|mdc|markdown|txt)$/i,
  /^rules\/(?:[^/.][^/]*\/)*[^/.][^/]*\.(?:md|mdc|markdown)$/i,
  /^assets\/[^/.][^/]*\.(?:png|jpe?g|webp|svg)$/i,
];

const MAX_PACKAGE_FILES = 128;
const MAX_SINGLE_FILE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_PACKAGE_BYTES = 16 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 5;
const PLUGIN_NAME_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

function isSafeHttpsArchiveUrl(url: URL): boolean {
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]" || host.endsWith(".localhost")) return false;
  if (isIP(host) === 4) {
    const [a, b] = host.split(".").map(Number);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b !== undefined && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return false;
    }
  }
  const stripped = host.replace(/^\[|\]$/g, "");
  if (isIP(stripped) === 6) {
    if (
      stripped === "::1" ||
      stripped === "::" ||
      stripped.startsWith("::ffff:") ||
      stripped.startsWith("fc") ||
      stripped.startsWith("fd") ||
      /^fe[89ab]/.test(stripped)
    ) {
      return false;
    }
  }
  return true;
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new PluginMarketplaceError(`${label} exceeds the 32 MiB download limit.`);
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new PluginMarketplaceError(`${label} exceeds the 32 MiB download limit.`);
    }
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PluginMarketplaceError(`${label} exceeds the 32 MiB download limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function downloadHttpsArchive(
  initialUrl: string,
  fetchFn: typeof fetch,
  signal: AbortSignal | undefined,
  label: string,
): Promise<Uint8Array> {
  let current = new URL(initialUrl);
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    if (!isSafeHttpsArchiveUrl(current)) {
      throw new PluginMarketplaceError(`Refused unsafe archive download URL "${current.href}".`);
    }
    const response = await fetchFn(current.href, {
      signal: signal ?? AbortSignal.timeout(30_000),
      redirect: "manual",
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || hop === MAX_REDIRECT_HOPS) {
        throw new PluginMarketplaceError(
          `Archive download redirected too many times or lacked Location.`,
        );
      }
      current = new URL(location, current);
      continue;
    }
    if (!response.ok) {
      throw new PluginMarketplaceError(
        `Failed to download ${label.toLowerCase()} (HTTP ${response.status}).`,
      );
    }
    return readBoundedResponseBytes(response, MAX_DOWNLOAD_BYTES, label);
  }
  throw new PluginMarketplaceError(`Failed to download ${label.toLowerCase()}.`);
}

function isAllowedPackageFile(relPath: string): boolean {
  if (!relPath || relPath.includes("\\") || relPath.startsWith("/") || relPath.includes("\0"))
    return false;
  const normalized = posix.normalize(relPath);
  if (normalized !== relPath || normalized === "." || normalized.startsWith("../")) return false;
  return ALLOWED_ARCHIVE_FILES.some((pattern) => pattern.test(normalized));
}

function parseGitHubRepoUrl(
  rawUrl: string,
): { owner: string; repo: string; ref?: string } | undefined {
  const url = URL.parse(rawUrl);
  if (!url || url.protocol !== "https:" || url.hostname !== "github.com") return;
  const segments = url.pathname
    .replace(/\.git$/, "")
    .split("/")
    .filter(Boolean);
  if (segments.length < 2) return;
  const [owner, repo, maybeTree, ref] = segments;
  if (!owner || !repo) return;
  return {
    owner,
    repo,
    ...(maybeTree === "tree" && ref ? { ref } : {}),
  };
}

function within(root: string, path: string): boolean {
  const local = relative(root, path);
  return local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local);
}

/**
 * Fetch and validate a marketplace catalog from either a GitHub repo URL
 * (e.g. `https://github.com/becksclair/heliasar-marketplace`) or a local directory path.
 */
export async function fetchMarketplaceCatalog(
  marketplaceUrl: string,
  options: { fetchFn?: typeof fetch; signal?: AbortSignal } = {},
): Promise<MarketplaceCatalog> {
  const fetchFn = options.fetchFn ?? fetch;

  const github = parseGitHubRepoUrl(marketplaceUrl);
  if (github) {
    const ref = github.ref ?? "main";
    const candidates = [
      `https://raw.githubusercontent.com/${github.owner}/${github.repo}/${encodeURIComponent(ref)}/.agents/plugins/marketplace.json`,
      `https://raw.githubusercontent.com/${github.owner}/${github.repo}/${encodeURIComponent(ref)}/marketplace.json`,
    ];
    let lastStatus = 0;
    for (const candidate of candidates) {
      const response = await fetchFn(candidate, {
        signal: options.signal ?? AbortSignal.timeout(15_000),
        redirect: "error",
      });
      lastStatus = response.status;
      if (response.status === 404) continue;
      if (!response.ok) {
        throw new PluginMarketplaceError(`Marketplace fetch failed with HTTP ${response.status}.`);
      }
      const raw = await response.json();
      const parsed = marketplaceCatalogSchema.safeParse(raw);
      if (!parsed.success) {
        throw new PluginMarketplaceError("Marketplace catalog JSON is invalid.");
      }
      return parsed.data;
    }
    throw new PluginMarketplaceError(
      `Marketplace catalog was not found (HTTP ${lastStatus || 404}).`,
    );
  }

  // Local filesystem marketplace directory
  const resolved = await realpath(marketplaceUrl).catch(() => undefined);
  if (!resolved) throw new PluginMarketplaceError("Marketplace path does not exist.");
  using contained = new ContainedDirectory(resolved);
  for (const rel of [".agents/plugins/marketplace.json", "marketplace.json"]) {
    try {
      await using handle = await contained.openFile(rel);
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_SINGLE_FILE_BYTES) continue;
      const raw = JSON.parse(await handle.readFile("utf8"));
      const parsed = marketplaceCatalogSchema.safeParse(raw);
      if (!parsed.success) throw new PluginMarketplaceError("Marketplace catalog JSON is invalid.");
      return parsed.data;
    } catch (error) {
      if (error instanceof PluginMarketplaceError) throw error;
    }
  }
  throw new PluginMarketplaceError("Marketplace directory has no readable marketplace.json.");
}

async function collectDirectoryFiles(root: string, prefix = ""): Promise<string[]> {
  const dir = prefix ? join(root, prefix) : root;
  const entries = (await readdir(dir, { withFileTypes: true })).toSorted((a, b) =>
    a.name.localeCompare(b.name, "en"),
  );
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (
        entry.name === ".git" ||
        entry.name === "node_modules" ||
        entry.name === "target" ||
        entry.name === "dist"
      )
        continue;
      files.push(...(await collectDirectoryFiles(root, rel)));
    } else if (entry.isFile() && isAllowedPackageFile(rel)) {
      files.push(rel);
    }
  }
  return files;
}

async function extractArchiveToStaging(
  archiveBytes: Uint8Array,
  staging: string,
  expectedSha256?: string,
): Promise<string[]> {
  if (expectedSha256) {
    const actual = createHash("sha256").update(archiveBytes).digest("hex");
    if (actual !== expectedSha256) {
      throw new PluginMarketplaceError("Plugin archive SHA-256 digest mismatch.");
    }
  }
  const archive = new Bun.Archive(archiveBytes);
  const entries = await archive.files();
  // Support archives with either root files or a single top-level wrapper directory (e.g. GitHub tarballs).
  const rawNames = [...entries.keys()].toSorted();
  const firstSegment = rawNames[0]?.split("/")[0];
  const hasCommonWrapper =
    firstSegment !== undefined &&
    rawNames.length > 0 &&
    rawNames.every((name) => name.startsWith(`${firstSegment}/`)) &&
    !rawNames.some(isAllowedPackageFile);

  const written: string[] = [];
  let totalBytes = 0;
  for (const [entryPath, file] of entries) {
    const rel = hasCommonWrapper ? entryPath.slice(firstSegment!.length + 1) : entryPath;
    if (!isAllowedPackageFile(rel)) continue;
    if (written.length >= MAX_PACKAGE_FILES) {
      throw new PluginMarketplaceError("Plugin package exceeds maximum allowed file count.");
    }
    const bytes = await file.bytes();
    if (bytes.byteLength > MAX_SINGLE_FILE_BYTES) {
      throw new PluginMarketplaceError(`Plugin file "${rel}" exceeds the 5 MiB size limit.`);
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_TOTAL_PACKAGE_BYTES) {
      throw new PluginMarketplaceError("Plugin package exceeds the 16 MiB total size limit.");
    }
    const target = join(staging, rel);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
    written.push(rel);
  }
  return written.toSorted();
}

async function copyDirectoryToStaging(sourceRoot: string, staging: string): Promise<string[]> {
  const realSource = await realpath(sourceRoot);
  using contained = new ContainedDirectory(realSource);
  const files = await collectDirectoryFiles(realSource);
  if (files.length > MAX_PACKAGE_FILES) {
    throw new PluginMarketplaceError("Plugin package exceeds maximum allowed file count.");
  }
  let totalBytes = 0;
  for (const rel of files) {
    await using handle = await contained.openFile(rel);
    const info = await handle.stat();
    if (info.size > MAX_SINGLE_FILE_BYTES) {
      throw new PluginMarketplaceError(`Plugin file "${rel}" exceeds the 5 MiB size limit.`);
    }
    totalBytes += info.size;
    if (totalBytes > MAX_TOTAL_PACKAGE_BYTES) {
      throw new PluginMarketplaceError("Plugin package exceeds the 16 MiB total size limit.");
    }
    const target = join(staging, rel);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await pipeline(
      handle.createReadStream({ autoClose: false }),
      createWriteStream(target, { flags: "wx", mode: 0o600 }),
    );
  }
  return files.toSorted();
}

export type FullPluginInstallOptions = {
  pluginsRoot?: string;
  stateDirectory: string;
  stateStore: PluginStateStore;
  grants: PortableMcpGrants;
  enable?: boolean;
  permissionTier?: PluginPermissionTier;
  replace?: boolean;
  expectedPluginName?: string;
  expectedSha256?: string;
  sourceMetadata?: PluginInstallSource;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
};

export type FullPluginInstallResult = {
  plugin: string;
  version?: string;
  displayName?: string;
  destination: string;
  files: string[];
  mcpServers: string[];
  skills: string[];
  enabled: boolean;
  permissionTier: PluginPermissionTier;
};

/**
 * Install a full OpenAI/Agent Plugin package (manifest + mcp.json + skills/references + assets)
 * from a local directory or `.tar.gz` archive into `~/.overseer/plugins/<name>`.
 */
export async function installFullPluginPackage(
  sourcePathOrUrl: string,
  options: FullPluginInstallOptions,
): Promise<FullPluginInstallResult> {
  const pluginsRoot = resolve(options.pluginsRoot ?? join(homedir(), ".overseer", "plugins"));
  await mkdir(pluginsRoot, { recursive: true, mode: 0o700 });
  const realRoot = await realpath(pluginsRoot);
  const staging = await mkdtemp(join(realRoot, ".overseer-pkg-"));

  let destinationPlaced: string | undefined;
  let backedUpDestination: string | undefined;
  let backupDir: string | undefined;

  try {
    let files: string[];
    let sourceMetadata = options.sourceMetadata;

    const remoteUrl = URL.parse(sourcePathOrUrl);
    if (remoteUrl && remoteUrl.protocol === "https:") {
      const fetchFn = options.fetchFn ?? fetch;
      const bytes = await downloadHttpsArchive(
        sourcePathOrUrl,
        fetchFn,
        options.signal,
        "Plugin archive",
      );
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      files = await extractArchiveToStaging(bytes, staging, options.expectedSha256);
      sourceMetadata ??= { kind: "archive", path: sourcePathOrUrl, sha256 };
    } else {
      const resolvedSource = await realpath(sourcePathOrUrl).catch(() => undefined);
      if (!resolvedSource) {
        throw new PluginMarketplaceError(`Plugin source "${sourcePathOrUrl}" was not found.`);
      }
      const info = await stat(resolvedSource);
      if (info.isDirectory()) {
        files = await copyDirectoryToStaging(resolvedSource, staging);
        sourceMetadata ??= { kind: "local", path: resolvedSource };
      } else if (info.isFile()) {
        if (info.size > MAX_DOWNLOAD_BYTES) {
          throw new PluginMarketplaceError("Plugin archive exceeds the 32 MiB size limit.");
        }
        const bytes = new Uint8Array(await readFile(resolvedSource));
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        files = await extractArchiveToStaging(bytes, staging, options.expectedSha256);
        sourceMetadata ??= { kind: "archive", path: resolvedSource, sha256 };
      } else {
        throw new PluginMarketplaceError("Plugin source must be a directory or archive file.");
      }
    }

    // Validate the staged package manifest and components before touching any existing install.
    const diagnostics: { path: string; message: string }[] = [];
    const manifest = await readPortablePluginManifest(staging, (path, message) =>
      diagnostics.push({ path, message }),
    );
    if (!manifest) {
      throw new PluginMarketplaceError(
        `No valid plugin manifest found in package (${Object.values(manifestPaths).join(", ")}).`,
      );
    }

    const pluginName = manifest.manifest.name;
    if (options.expectedPluginName && pluginName !== options.expectedPluginName) {
      throw new PluginMarketplaceError(
        `Plugin package declared name "${pluginName}", expected "${options.expectedPluginName}".`,
      );
    }
    const destination = join(realRoot, pluginName);
    if (!within(realRoot, destination) || basename(destination) !== pluginName) {
      throw new PluginMarketplaceError("Invalid plugin destination name.");
    }

    const exists = await lstat(destination).catch(() => undefined);
    if (exists && !options.replace) {
      throw new PluginMarketplaceError(`Plugin "${pluginName}" is already installed.`);
    }

    // Validate components inside staging, then swap atomically with rollback backup if replacing.
    const stagingVerifyRoot = await mkdtemp(join(realRoot, ".overseer-verify-"));
    try {
      const verifyTarget = join(stagingVerifyRoot, pluginName);
      await rename(staging, verifyTarget);
      const stagedCatalog = await discoverPortablePluginPackages([stagingVerifyRoot]);
      const stagedPkg = stagedCatalog.plugins.find((entry) => entry.name === pluginName);
      if (!stagedPkg) {
        throw new PluginMarketplaceError(`Staged plugin "${pluginName}" failed validation.`);
      }
      if (exists) {
        backupDir = await mkdtemp(join(realRoot, ".overseer-backup-"));
        await rename(destination, join(backupDir, pluginName));
        backedUpDestination = destination;
      }
      await rename(verifyTarget, destination);
      destinationPlaced = destination;
    } finally {
      await rm(stagingVerifyRoot, { recursive: true, force: true });
    }

    // Discover and resolve all MCP targets at the final destination before mutating SQLite.
    const catalog = await discoverPortablePluginPackages([realRoot]);
    const pkg = catalog.plugins.find((entry) => entry.name === pluginName);
    if (!pkg) {
      throw new PluginMarketplaceError(`Installed plugin "${pluginName}" failed validation.`);
    }

    const enable = options.enable ?? true;
    const resolvedServers: { name: string; revision: string }[] = [];
    const serverNames: string[] = [];
    for (const server of pkg.components.mcpServers) {
      serverNames.push(server.name);
      if (enable) {
        const { revision } = await resolvePortableMcpTarget(
          { plugin: pluginName, server: server.name },
          options.stateDirectory,
          [realRoot],
        );
        resolvedServers.push({ name: server.name, revision });
      }
    }

    // All async checks passed; update state store, stale cache, and grants cleanly.
    if (exists) {
      options.grants.disablePlugin(pluginName);
      options.stateStore.clearCachedTools(pluginName);
    }
    const record = options.stateStore.upsertInstallation({
      plugin: pluginName,
      enabled: enable,
      permissionTier: options.permissionTier,
      source: sourceMetadata,
    });
    for (const server of resolvedServers) {
      options.grants.enable({ plugin: pluginName, server: server.name }, server.revision);
    }

    if (backupDir) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    }

    return {
      plugin: pluginName,
      version: pkg.version,
      displayName: pkg.interface?.displayName,
      destination,
      files,
      mcpServers: serverNames,
      skills: pkg.components.skills.map((s) => s.name),
      enabled: record.enabled,
      permissionTier: record.permissionTier,
    };
  } catch (error) {
    if (destinationPlaced) {
      await rm(destinationPlaced, { recursive: true, force: true }).catch(() => undefined);
    }
    if (backedUpDestination && backupDir) {
      await rename(join(backupDir, basename(backedUpDestination)), backedUpDestination).catch(
        () => undefined,
      );
    }
    if (backupDir) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    }
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    if (error instanceof PluginMarketplaceError || error instanceof ContainedFileError) {
      throw new PluginMarketplaceError(error.message);
    }
    throw error;
  }
}

async function installSubdirFromRemoteTarball(
  tarballUrl: string,
  subdir: string,
  pluginName: string,
  options: FullPluginInstallOptions,
): Promise<FullPluginInstallResult> {
  const relSubdir = posix.normalize(subdir.replace(/^\.\//, "").replace(/\/+$/, ""));
  if (!relSubdir || relSubdir === "." || relSubdir.startsWith("../") || relSubdir.startsWith("/")) {
    throw new PluginMarketplaceError(`Invalid marketplace subdirectory path "${subdir}".`);
  }
  const fetchFn = options.fetchFn ?? fetch;
  const rawTarball = await downloadHttpsArchive(
    tarballUrl,
    fetchFn,
    options.signal,
    "Repository archive",
  );
  const archive = new Bun.Archive(rawTarball);
  const entries = await archive.files();
  const subset: Record<string, Uint8Array> = {};
  let fileCount = 0;
  let totalBytes = 0;
  for (const [entryPath, file] of entries) {
    const slash = entryPath.indexOf("/");
    if (slash < 0) continue;
    const insideRepo = entryPath.slice(slash + 1);
    const prefix = `${relSubdir}/`;
    if (!insideRepo.startsWith(prefix)) continue;
    const rel = insideRepo.slice(prefix.length);
    if (!isAllowedPackageFile(rel)) continue;
    fileCount += 1;
    if (fileCount > MAX_PACKAGE_FILES) {
      throw new PluginMarketplaceError("Plugin package exceeds maximum allowed file count.");
    }
    const bytes = await file.bytes();
    if (bytes.byteLength > MAX_SINGLE_FILE_BYTES) {
      throw new PluginMarketplaceError(`Plugin file "${rel}" exceeds the 5 MiB size limit.`);
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_TOTAL_PACKAGE_BYTES) {
      throw new PluginMarketplaceError("Plugin package exceeds the 16 MiB total size limit.");
    }
    subset[rel] = bytes;
  }
  if (fileCount === 0) {
    throw new PluginMarketplaceError(
      `Marketplace path "${subdir}" contained no valid plugin files.`,
    );
  }
  const subArchive = new Bun.Archive(subset, { compress: "gzip" });
  await mkdir(options.stateDirectory, { recursive: true, mode: 0o700 });
  const tempDir = await mkdtemp(join(options.stateDirectory, "mp-sub-"));
  try {
    const archiveFile = join(tempDir, `${pluginName}.tar.gz`);
    await writeFile(archiveFile, await subArchive.bytes(), { mode: 0o600 });
    return await installFullPluginPackage(archiveFile, options);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

/**
 * Install one named plugin from a marketplace (GitHub repo or local directory marketplace).
 */
export async function installFromMarketplace(
  marketplaceId: string,
  marketplaceUrl: string,
  pluginName: string,
  options: FullPluginInstallOptions,
): Promise<FullPluginInstallResult> {
  const catalog = await fetchMarketplaceCatalog(marketplaceUrl, {
    fetchFn: options.fetchFn,
    signal: options.signal,
  });
  const entry = catalog.plugins.find((item) => item.name === pluginName);
  if (!entry) {
    throw new PluginMarketplaceError(
      `Plugin "${pluginName}" was not found in marketplace "${catalog.name}".`,
    );
  }

  const sourceMetadata: PluginInstallSource = {
    kind: "marketplace",
    marketplaceId,
    plugin: pluginName,
    url: marketplaceUrl,
  };
  const nextOptions: FullPluginInstallOptions = {
    ...options,
    expectedPluginName: pluginName,
    sourceMetadata,
  };

  if (entry.source.source === "archive") {
    return installFullPluginPackage(entry.source.url, {
      ...nextOptions,
      expectedSha256: entry.source.sha256,
    });
  }

  if (entry.source.source === "github") {
    const ref = entry.source.ref ?? "main";
    const tarballUrl = `https://codeload.github.com/${entry.source.repo}/tar.gz/${encodeURIComponent(ref)}`;
    if (!entry.source.path) {
      return installFullPluginPackage(tarballUrl, nextOptions);
    }
    return installSubdirFromRemoteTarball(tarballUrl, entry.source.path, pluginName, nextOptions);
  }

  // `local` source relative to the marketplace
  const github = parseGitHubRepoUrl(marketplaceUrl);
  if (github) {
    const ref = github.ref ?? "main";
    const tarballUrl = `https://codeload.github.com/${github.owner}/${github.repo}/tar.gz/${encodeURIComponent(ref)}`;
    return installSubdirFromRemoteTarball(tarballUrl, entry.source.path, pluginName, nextOptions);
  }

  const localMarketplaceRoot = await realpath(marketplaceUrl);
  const pluginDir = await realpath(resolve(localMarketplaceRoot, entry.source.path)).catch(
    () => undefined,
  );
  if (!pluginDir || !within(localMarketplaceRoot, pluginDir)) {
    throw new PluginMarketplaceError(
      `Marketplace plugin path "${entry.source.path}" is missing or escapes the marketplace.`,
    );
  }
  return installFullPluginPackage(pluginDir, nextOptions);
}

/**
 * Uninstall a daemon-managed plugin from `~/.overseer/plugins/<name>`, disabling its MCP grants,
 * revoking cached OAuth credentials, and clearing cached tool catalogs.
 */
export async function uninstallFullPluginPackage(
  pluginName: string,
  options: {
    pluginsRoot?: string;
    stateDirectory: string;
    stateStore: PluginStateStore;
    grants: PortableMcpGrants;
    onBeforeDelete?: (pluginName: string) => Promise<void> | void;
  },
): Promise<{ removed: boolean }> {
  if (!PLUGIN_NAME_PATTERN.test(pluginName)) {
    throw new PluginMarketplaceError("Invalid plugin name.");
  }

  const pluginsRoot = resolve(options.pluginsRoot ?? join(homedir(), ".overseer", "plugins"));
  const realRoot = await realpath(pluginsRoot).catch(() => undefined);

  await options.onBeforeDelete?.(pluginName);

  // Discover any HTTP MCP servers first so we can remove their OAuth token files.
  if (realRoot) {
    const catalog = await discoverPortablePluginPackages([realRoot]);
    const pkg = catalog.plugins.find((entry) => entry.name === pluginName);
    if (pkg) {
      for (const server of pkg.components.mcpServers) {
        if (server.declaration.type === "streamable-http") {
          await disconnectPortableMcpOAuth(
            options.stateDirectory,
            { plugin: pluginName, server: server.name },
            server.declaration.url,
          );
        }
      }
    }
  }

  // Always clear every SQLite grant and cached record, even if the on-disk directory is gone/broken.
  options.grants.disablePlugin(pluginName);
  options.stateStore.removeInstallation(pluginName);

  if (!realRoot) return { removed: false };
  const target = join(realRoot, pluginName);
  if (!within(realRoot, target) || basename(target) !== pluginName) {
    throw new PluginMarketplaceError("Invalid plugin name.");
  }
  const existing = await lstat(target).catch(() => undefined);
  if (!existing) return { removed: false };
  await rm(target, { recursive: true, force: true });
  return { removed: true };
}
