import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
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
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { ContainedDirectory, ContainedFileError } from "./contained-directory.ts";
import type {
  PluginInstallSource,
  PluginPermissionTier,
  PluginStateStore,
} from "./plugin-state-store.ts";
import type { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { clearPortableMcpScopeRequest, disconnectPortableMcpOAuth } from "./portable-mcp-oauth.ts";
import { resolvePortableMcpTarget, remoteTarget, fingerprint } from "./portable-mcp-target.ts";
import { manifestPaths } from "./portable-plugins-schema.ts";
import {
  discoverPortablePluginPackages,
  portableMcpServers,
  readPortablePluginManifest,
  type DiscoveredPortablePluginPackage,
  type PortablePluginManifest,
} from "./portable-plugins.ts";

/** Whether a package comes from where the installed one did, so replacing it is an update. */
export function isSameSource(
  installed: PluginInstallSource | undefined,
  next: PluginInstallSource,
): boolean {
  if (next.kind === "marketplace")
    return (
      installed?.kind === "marketplace" &&
      installed.marketplaceId === next.marketplaceId &&
      (!installed.url || installed.url === next.url)
    );
  return installed?.kind === next.kind && installed.path === next.path;
}

export class PluginMarketplaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginMarketplaceError";
  }
}

function isValidGitHubSegment(segment: string): boolean {
  if (!segment || segment.length > 100) return false;
  if (segment === "." || segment === ".." || segment.startsWith(".") || segment.endsWith("."))
    return false;
  if (segment.includes("..")) return false;
  return /^[A-Za-z0-9_.-]+$/.test(segment);
}

function isValidGitHubRef(ref: string): boolean {
  if (!ref || ref.length > 128) return false;
  if (ref === "." || ref === ".." || ref.includes("..") || ref.includes("\\") || ref.includes("\0"))
    return false;
  if (ref.startsWith("/") || ref.endsWith("/")) return false;
  return !ref.split("/").some((part) => part === "" || part === "." || part === "..");
}

/** A caller's cancellation never replaces the network timeout. */
function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

const marketplacePluginSourceSchema = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("local"),
    path: z.string().trim().min(1),
  }),
  z.strictObject({
    source: z.literal("github"),
    repo: z
      .string()
      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
      .refine((value) => {
        const [owner, repo] = value.split("/");
        return Boolean(owner && repo && isValidGitHubSegment(owner) && isValidGitHubSegment(repo));
      }, "Invalid GitHub owner/repo."),
    ref: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine(isValidGitHubRef, "Invalid GitHub ref.")
      .optional(),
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
const GITHUB_FETCH_CONCURRENCY = 6;
const GITHUB_CLI_TOKEN_TIMEOUT_MS = 15_000;
const PLUGIN_NAME_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

function isGitHubTokenHost(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    (url.hostname === "api.github.com" ||
      url.hostname === "raw.githubusercontent.com" ||
      url.hostname === "codeload.github.com")
  );
}

/** Finder-launched apps get a minimal PATH; include the usual gh install locations. */
function githubCliEnvironment(): NodeJS.ProcessEnv {
  const home = process.env.HOME ?? homedir();
  const extras = [
    join(home, ".local/bin"),
    ...(process.platform === "darwin" ? ["/opt/homebrew/bin"] : []),
    "/usr/local/bin",
  ];
  const pathEntries = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const extra of extras) {
    if (!pathEntries.includes(extra)) pathEntries.push(extra);
  }
  return {
    ...process.env,
    HOME: home,
    PATH: pathEntries.join(delimiter),
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
  };
}

export async function resolveGitHubToken(
  explicitToken: string | undefined,
  useAmbientFallbacks: boolean,
): Promise<string | undefined> {
  if (explicitToken !== undefined) {
    const trimmed = explicitToken.trim();
    return trimmed || undefined;
  }
  const envToken =
    process.env.OVERSEER_GITHUB_TOKEN?.trim() ||
    process.env.GH_TOKEN?.trim() ||
    process.env.GITHUB_TOKEN?.trim();
  if (envToken) return envToken;
  if (!useAmbientFallbacks) return undefined;
  let token: string | undefined;
  try {
    const proc = Bun.spawn(["gh", "auth", "token", "--hostname", "github.com"], {
      env: githubCliEnvironment(),
      stdout: "pipe",
      stderr: "ignore",
    });
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {}
    }, GITHUB_CLI_TOKEN_TIMEOUT_MS);
    timer.unref?.();
    try {
      const output = await new Response(proc.stdout).text();
      const exitCode = await proc.exited;
      if (exitCode === 0 && output.trim()) token = output.trim();
    } finally {
      clearTimeout(timer);
    }
  } catch {
    token = undefined;
  }
  return token;
}

function githubHeaders(url: URL, token: string | undefined, accept?: string): HeadersInit {
  const headers: Record<string, string> = {
    "user-agent": "overseer-plugin-installer",
  };
  if (accept) headers.accept = accept;
  if (token && isGitHubTokenHost(url)) {
    headers.authorization = `Bearer ${token}`;
  }
  return headers;
}

function isSafePublicIp(address: string): boolean {
  const stripped = address.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(stripped) === 4) {
    const [a, b] = stripped.split(".").map(Number);
    if (
      a === undefined ||
      b === undefined ||
      a === 0 ||
      a === 10 ||
      (a === 100 && b >= 64 && b <= 127) ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    ) {
      return false;
    }
    return true;
  }
  if (isIP(stripped) === 6) {
    if (
      stripped === "::1" ||
      stripped === "::" ||
      stripped.startsWith("::ffff:") ||
      stripped.startsWith("fc") ||
      stripped.startsWith("fd") ||
      /^fe[89ab]/.test(stripped) ||
      stripped.startsWith("ff")
    ) {
      return false;
    }
    return true;
  }
  return false;
}

export function isSafeHttpsArchiveUrl(url: URL): boolean {
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    !host ||
    host === "localhost" ||
    host === "[::1]" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".ts.net")
  ) {
    return false;
  }
  const stripped = host.replace(/^\[|\]$/g, "");
  if (isIP(stripped) !== 0) {
    return isSafePublicIp(stripped);
  }
  return true;
}

async function assertSafeDownloadTarget(url: URL, resolveDns: boolean): Promise<void> {
  if (!isSafeHttpsArchiveUrl(url)) {
    throw new PluginMarketplaceError(`Refused unsafe archive download URL "${url.href}".`);
  }
  if (!resolveDns) return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) return;
  let records: Array<{ address: string }>;
  try {
    records = await dnsLookup(host, { all: true, verbatim: true });
  } catch {
    throw new PluginMarketplaceError(`Could not resolve archive host "${host}".`);
  }
  if (records.length === 0 || records.some((r) => !isSafePublicIp(r.address))) {
    throw new PluginMarketplaceError(`Refused unsafe archive download URL "${url.href}".`);
  }
}

function formatLimitLabel(maxBytes: number): string {
  const mib = maxBytes / (1024 * 1024);
  return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`;
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  const limitText = formatLimitLabel(maxBytes);
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new PluginMarketplaceError(`${label} exceeds the ${limitText} download limit.`);
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new PluginMarketplaceError(`${label} exceeds the ${limitText} download limit.`);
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
        throw new PluginMarketplaceError(`${label} exceeds the ${limitText} download limit.`);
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
  githubToken?: string,
  resolveDns = false,
): Promise<Uint8Array> {
  let current = new URL(initialUrl);
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    await assertSafeDownloadTarget(current, resolveDns);
    const headers =
      githubToken && isGitHubTokenHost(current)
        ? { authorization: `Bearer ${githubToken}`, "user-agent": "overseer-plugin-installer" }
        : undefined;
    const response = await fetchFn(current.href, {
      signal: withTimeout(signal, 30_000),
      redirect: "manual",
      ...(headers ? { headers } : {}),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location || hop === MAX_REDIRECT_HOPS) {
        throw new PluginMarketplaceError(
          `Archive download redirected too many times or lacked Location.`,
        );
      }
      current = new URL(location, current);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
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

export function parseGitHubRepoUrl(
  rawUrl: string,
): { owner: string; repo: string; ref?: string; path?: string } | undefined {
  const url = URL.parse(rawUrl);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.hostname !== "github.com" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return;
  }
  const segments = url.pathname
    .replace(/\.git$/, "")
    .split("/")
    .filter(Boolean);
  if (segments.length !== 2 && !(segments.length >= 4 && segments[2] === "tree")) {
    return;
  }
  const [owner, repo, maybeTree, ref, ...rest] = segments;
  if (!owner || !repo || !isValidGitHubSegment(owner) || !isValidGitHubSegment(repo)) return;
  if (maybeTree === "tree" && (!ref || !isValidGitHubRef(ref))) return;
  const subPath = maybeTree === "tree" && ref && rest.length > 0 ? rest.join("/") : undefined;
  return {
    owner,
    repo,
    ...(maybeTree === "tree" && ref ? { ref } : {}),
    ...(subPath ? { path: subPath } : {}),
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
  options: { fetchFn?: typeof fetch; signal?: AbortSignal; githubToken?: string } = {},
): Promise<MarketplaceCatalog> {
  const fetchFn = options.fetchFn ?? fetch;

  const github = parseGitHubRepoUrl(marketplaceUrl);
  if (github) {
    const token = await resolveGitHubToken(options.githubToken, options.fetchFn === undefined);
    const ref = github.ref ?? "main";
    const candidates = [
      `https://raw.githubusercontent.com/${github.owner}/${github.repo}/${encodeURIComponent(ref)}/.agents/plugins/marketplace.json`,
      `https://raw.githubusercontent.com/${github.owner}/${github.repo}/${encodeURIComponent(ref)}/marketplace.json`,
      `https://raw.githubusercontent.com/${github.owner}/${github.repo}/${encodeURIComponent(ref)}/.claude-plugin/marketplace.json`,
    ];
    let lastStatus = 0;
    for (const candidate of candidates) {
      const candidateUrl = new URL(candidate);
      const response = await fetchFn(candidate, {
        signal: withTimeout(options.signal, 15_000),
        redirect: "error",
        ...(token ? { headers: githubHeaders(candidateUrl, token) } : {}),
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
      `Marketplace catalog was not found (HTTP ${lastStatus || 404}). ` +
        'If the repository is private, sign in with "gh auth login" or set OVERSEER_GITHUB_TOKEN.',
    );
  }

  // Local filesystem marketplace directory
  const resolved = await realpath(marketplaceUrl).catch(() => undefined);
  if (!resolved) throw new PluginMarketplaceError("Marketplace path does not exist.");
  using contained = new ContainedDirectory(resolved);
  for (const rel of [
    ".agents/plugins/marketplace.json",
    "marketplace.json",
    ".claude-plugin/marketplace.json",
  ]) {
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

const BACKUP_PREFIX = ".overseer-backup-";

/** Put back any package whose replacement was cut off before it was saved. */
export async function recoverInterruptedReplacements(
  pluginsRoot: string,
  stateStore: Pick<PluginStateStore, "unfinishedReplacement" | "finishReplacement">,
): Promise<void> {
  const entries = await readdir(pluginsRoot).catch(() => []);
  for (const entry of entries.filter((name) => name.startsWith(BACKUP_PREFIX))) {
    const backup = join(pluginsRoot, entry);
    for (const plugin of await readdir(backup)) {
      if (stateStore.unfinishedReplacement(plugin) !== entry) continue;
      const destination = join(pluginsRoot, plugin);
      await rm(destination, { recursive: true, force: true });
      await rename(join(backup, plugin), destination);
      stateStore.finishReplacement(plugin);
    }
    await rm(backup, { recursive: true, force: true });
  }
}

/**
 * Why a server the installed version has would vanish because the new package describes it badly.
 * Discovery skips such servers, which is indistinguishable from removing them on purpose.
 */
async function unreadableServers(
  root: string,
  { format, manifest, file, mcpAuth }: PortablePluginManifest,
  installed: DiscoveredPortablePluginPackage | undefined,
): Promise<string | undefined> {
  const problems: { message: string; server?: string }[] = [];
  const servers = await portableMcpServers(
    root,
    format,
    manifest,
    file,
    (_path, message, server) => problems.push({ message, server }),
    mcpAuth,
  );
  const kept = new Set(servers.map(({ name }) => name));
  const gone = new Set(
    installed?.components.mcpServers.map(({ name }) => name).filter((name) => !kept.has(name)),
  );
  if (gone.size === 0) return undefined;
  return problems.find(({ server }) => server === undefined || gone.has(server))?.message;
}

export type FullPluginInstallOptions = {
  pluginsRoot?: string;
  stateDirectory: string;
  stateStore: PluginStateStore;
  grants: PortableMcpGrants;
  /** Defaults to the current state when replacing, otherwise to enabled. */
  enable?: boolean;
  permissionTier?: PluginPermissionTier;
  replace?: boolean;
  /** Only update an installed copy. It must still be there, and the new one must be able to run. */
  update?: boolean;
  expectedPluginName?: string;
  expectedSha256?: string;
  sourceMetadata?: PluginInstallSource;
  githubToken?: string;
  treatAsArchive?: boolean;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  /** The version its marketplace lists right now. */
  listedVersion?: string;
  /** Runs on the validated package before the installed one is touched. Throw to keep the old one. */
  onBeforeReplace?: (replacement: PluginReplacement) => Promise<void> | void;
};

export type PluginReplacement = {
  plugin: string;
  installed?: DiscoveredPortablePluginPackage;
  staged: DiscoveredPortablePluginPackage;
  listedVersion?: string;
  /** Servers whose address and credentials stay the same. */
  unchanged: ReadonlySet<string>;
  source: PluginInstallSource;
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
  const githubSource = options.treatAsArchive ? undefined : parseGitHubRepoUrl(sourcePathOrUrl);
  if (githubSource) {
    return installFromGitHubRepo(
      githubSource.owner,
      githubSource.repo,
      githubSource.ref ?? "main",
      githubSource.path,
      options.expectedPluginName ?? githubSource.repo,
      {
        ...options,
        sourceMetadata: options.sourceMetadata ?? { kind: "archive", path: sourcePathOrUrl },
      },
    );
  }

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
      const resolveDns = options.fetchFn === undefined;
      const token =
        remoteUrl.hostname === "github.com" || isGitHubTokenHost(remoteUrl)
          ? await resolveGitHubToken(options.githubToken, resolveDns)
          : undefined;
      const bytes = await downloadHttpsArchive(
        sourcePathOrUrl,
        fetchFn,
        options.signal,
        "Plugin archive",
        token,
        resolveDns,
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
    if (!exists && options.update) {
      throw new PluginMarketplaceError(`Plugin "${pluginName}" is no longer installed.`);
    }
    if (exists && !options.replace) {
      throw new PluginMarketplaceError(`Plugin "${pluginName}" is already installed.`);
    }

    const enable =
      options.enable ??
      (exists ? options.stateStore.getInstallation(pluginName)?.enabled : undefined) ??
      true;

    const changedServers: { name: string; url: string; sameAddress: boolean }[] = [];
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
      // Find a missing executable or bad address while the installed version is still running.
      if (enable || options.update) {
        for (const { name } of stagedPkg.components.mcpServers)
          await resolvePortableMcpTarget(
            { plugin: pluginName, server: name },
            options.stateDirectory,
            [stagingVerifyRoot],
            destination,
          );
      }
      if (exists) {
        const installed = (await discoverPortablePluginPackages([realRoot])).plugins.find(
          (entry) => entry.name === pluginName,
        );
        const lost = await unreadableServers(verifyTarget, manifest, installed);
        if (lost) throw new PluginMarketplaceError(lost);
        const unchanged = new Set<string>();
        if (enable) {
          for (const { name, declaration } of stagedPkg.components.mcpServers) {
            if (declaration.type !== "streamable-http") continue;
            const grant = options.grants.get({ plugin: pluginName, server: name });
            if (!grant || grant.invalidated) continue;
            const target = remoteTarget(declaration.url, declaration.headers, declaration.auth);
            if (grant.transportRevision === fingerprint([pluginName, name, destination, target]))
              unchanged.add(name);
          }
        }
        await options.onBeforeReplace?.({
          plugin: pluginName,
          installed,
          staged: stagedPkg,
          listedVersion: options.listedVersion,
          unchanged,
          source: sourceMetadata,
        });
        const current = options.stateStore.getInstallation(pluginName)?.source;
        const sameSource = isSameSource(current, sourceMetadata);
        for (const { name, declaration } of installed?.components.mcpServers ?? []) {
          if (declaration.type !== "streamable-http") continue;
          const next = stagedPkg.components.mcpServers.find((server) => server.name === name);
          if (sameSource && next && fingerprint(declaration) === fingerprint(next.declaration))
            continue;
          const url = new URL(declaration.url).href;
          const sameAddress =
            next?.declaration.type === "streamable-http" &&
            new URL(next.declaration.url).href === url;
          changedServers.push({ name, url, sameAddress });
        }
        backupDir = await mkdtemp(join(realRoot, BACKUP_PREFIX));
        options.stateStore.startReplacement(pluginName, basename(backupDir));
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

    for (const { name, url, sameAddress } of changedServers) {
      const clear = sameAddress ? clearPortableMcpScopeRequest : disconnectPortableMcpOAuth;
      await clear(options.stateDirectory, { plugin: pluginName, server: name }, url);
    }

    // All async checks passed; update state store, stale cache, and grants cleanly.
    const record = options.stateStore.atomically(() => {
      if (exists) {
        options.grants.disablePlugin(pluginName);
        options.stateStore.clearCachedTools(pluginName);
        options.stateStore.finishReplacement(pluginName);
      }
      for (const server of resolvedServers) {
        options.grants.enable({ plugin: pluginName, server: server.name }, server.revision);
      }
      return options.stateStore.upsertInstallation({
        plugin: pluginName,
        enabled: enable,
        permissionTier: options.permissionTier,
        source: sourceMetadata,
      });
    });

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

const githubTreeResponseSchema = z.object({
  sha: z.string().min(1).optional(),
  truncated: z.boolean().optional(),
  tree: z.array(
    z.object({
      path: z.string(),
      type: z.string(),
      size: z.number().optional(),
    }),
  ),
});

function normalizeRepoSubdir(subdir: string | undefined): string {
  if (!subdir) return "";
  const cleaned = subdir.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!cleaned || cleaned === ".") return "";
  const relSubdir = posix.normalize(cleaned);
  if (!relSubdir || relSubdir === "." || relSubdir.startsWith("../") || relSubdir.startsWith("/")) {
    throw new PluginMarketplaceError(`Invalid marketplace subdirectory path "${subdir}".`);
  }
  return relSubdir;
}

async function packAndInstallSubset(
  subset: Record<string, Uint8Array>,
  pluginName: string,
  options: FullPluginInstallOptions,
): Promise<FullPluginInstallResult> {
  const subArchive = new Bun.Archive(subset, { compress: "gzip" });
  await mkdir(options.stateDirectory, { recursive: true, mode: 0o700 });
  const tempDir = await mkdtemp(join(options.stateDirectory, "mp-sub-"));
  try {
    const safeName = pluginName.replace(/[^a-z0-9.-]/gi, "-") || "plugin";
    const archiveFile = join(tempDir, `${safeName}.tar.gz`);
    await writeFile(archiveFile, await subArchive.bytes(), { mode: 0o600 });
    return await installFullPluginPackage(archiveFile, options);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function trySelectiveGitHubDownload(
  owner: string,
  repo: string,
  ref: string,
  relSubdir: string,
  fetchFn: typeof fetch,
  signal: AbortSignal | undefined,
  token: string | undefined,
): Promise<Record<string, Uint8Array> | undefined> {
  const treeUrl = new URL(
    `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
  );
  const treeRes = await fetchFn(treeUrl.href, {
    signal: withTimeout(signal, 15_000),
    redirect: "error",
    headers: githubHeaders(treeUrl, token, "application/vnd.github+json"),
  });
  if (!treeRes.ok) {
    // Fall back to tarball on 404/403 (e.g. GitHub API rate limits or stubbed fetch in tests).
    return undefined;
  }
  const parsed = githubTreeResponseSchema.safeParse(await treeRes.json().catch(() => null));
  if (!parsed.success || parsed.data.truncated) return undefined;

  const prefix = relSubdir ? `${relSubdir}/` : "";
  const selected: Array<{ repoPath: string; rel: string; size?: number }> = [];
  let declaredBytes = 0;
  for (const item of parsed.data.tree) {
    if (item.type !== "blob") continue;
    if (prefix && !item.path.startsWith(prefix)) continue;
    const rel = prefix ? item.path.slice(prefix.length) : item.path;
    if (!isAllowedPackageFile(rel)) continue;
    if (selected.length >= MAX_PACKAGE_FILES) {
      throw new PluginMarketplaceError("Plugin package exceeds maximum allowed file count.");
    }
    if (item.size !== undefined) {
      if (item.size > MAX_SINGLE_FILE_BYTES) {
        throw new PluginMarketplaceError(`Plugin file "${rel}" exceeds the 5 MiB size limit.`);
      }
      declaredBytes += item.size;
      if (declaredBytes > MAX_TOTAL_PACKAGE_BYTES) {
        throw new PluginMarketplaceError("Plugin package exceeds the 16 MiB total size limit.");
      }
    }
    selected.push({ repoPath: item.path, rel, size: item.size });
  }
  if (selected.length === 0) {
    throw new PluginMarketplaceError(
      `Repository path "${relSubdir || "."}" contained no valid plugin files.`,
    );
  }

  const candidateSha = parsed.data.sha;
  const downloadRef = candidateSha && /^[a-f0-9]{40}$/i.test(candidateSha) ? candidateSha : ref;
  if (!isValidGitHubRef(downloadRef)) {
    throw new PluginMarketplaceError("Invalid GitHub tree reference.");
  }
  const subset: Record<string, Uint8Array> = {};
  let totalBytes = 0;
  for (let i = 0; i < selected.length; i += GITHUB_FETCH_CONCURRENCY) {
    const batch = selected.slice(i, i + GITHUB_FETCH_CONCURRENCY);
    const downloaded = await Promise.all(
      batch.map(async (entry) => {
        const encodedPath = entry.repoPath.split("/").map(encodeURIComponent).join("/");
        const rawUrl = new URL(
          `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(downloadRef)}/${encodedPath}`,
        );
        const res = await fetchFn(rawUrl.href, {
          signal: withTimeout(signal, 20_000),
          redirect: "error",
          headers: githubHeaders(rawUrl, token),
        });
        if (!res.ok) {
          throw new PluginMarketplaceError(
            `Failed to download plugin file "${entry.rel}" (HTTP ${res.status}).`,
          );
        }
        const bytes = await readBoundedResponseBytes(
          res,
          MAX_SINGLE_FILE_BYTES,
          `Plugin file "${entry.rel}"`,
        );
        return { rel: entry.rel, bytes };
      }),
    );
    for (const item of downloaded) {
      totalBytes += item.bytes.byteLength;
      if (totalBytes > MAX_TOTAL_PACKAGE_BYTES) {
        throw new PluginMarketplaceError("Plugin package exceeds the 16 MiB total size limit.");
      }
      subset[item.rel] = item.bytes;
    }
  }
  return subset;
}

async function installSubdirFromRemoteTarball(
  tarballUrl: string,
  subdir: string,
  pluginName: string,
  options: FullPluginInstallOptions,
  githubToken?: string,
): Promise<FullPluginInstallResult> {
  const relSubdir = normalizeRepoSubdir(subdir);
  if (!relSubdir) {
    throw new PluginMarketplaceError(`Invalid marketplace subdirectory path "${subdir}".`);
  }
  const fetchFn = options.fetchFn ?? fetch;
  const rawTarball = await downloadHttpsArchive(
    tarballUrl,
    fetchFn,
    options.signal,
    "Repository archive",
    githubToken,
    options.fetchFn === undefined,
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
  return packAndInstallSubset(subset, pluginName, options);
}

async function installFromGitHubRepo(
  owner: string,
  repo: string,
  ref: string,
  subdir: string | undefined,
  pluginName: string,
  options: FullPluginInstallOptions,
): Promise<FullPluginInstallResult> {
  if (!isValidGitHubSegment(owner) || !isValidGitHubSegment(repo) || !isValidGitHubRef(ref)) {
    throw new PluginMarketplaceError(`Invalid GitHub repository or ref "${owner}/${repo}@${ref}".`);
  }
  const relSubdir = normalizeRepoSubdir(subdir);
  const fetchFn = options.fetchFn ?? fetch;
  const token = await resolveGitHubToken(options.githubToken, options.fetchFn === undefined);

  const selective = await trySelectiveGitHubDownload(
    owner,
    repo,
    ref,
    relSubdir,
    fetchFn,
    options.signal,
    token,
  );
  if (selective) {
    return packAndInstallSubset(selective, pluginName, options);
  }

  const tarballUrl = `https://codeload.github.com/${owner}/${repo}/tar.gz/${encodeURIComponent(ref)}`;
  if (!relSubdir) {
    return installFullPluginPackage(tarballUrl, { ...options, githubToken: token });
  }
  return installSubdirFromRemoteTarball(tarballUrl, relSubdir, pluginName, options, token);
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
    githubToken: options.githubToken,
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
    listedVersion: entry.version,
  };

  if (entry.source.source === "archive") {
    return installFullPluginPackage(entry.source.url, {
      ...nextOptions,
      expectedSha256: entry.source.sha256,
      treatAsArchive: true,
    });
  }

  if (entry.source.source === "github") {
    const [owner, repo] = entry.source.repo.split("/");
    if (!owner || !repo) {
      throw new PluginMarketplaceError(`Invalid GitHub repository "${entry.source.repo}".`);
    }
    return installFromGitHubRepo(
      owner,
      repo,
      entry.source.ref ?? "main",
      entry.source.path,
      pluginName,
      nextOptions,
    );
  }

  // `local` source relative to the marketplace
  const github = parseGitHubRepoUrl(marketplaceUrl);
  if (github) {
    return installFromGitHubRepo(
      github.owner,
      github.repo,
      github.ref ?? "main",
      entry.source.path,
      pluginName,
      nextOptions,
    );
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
            new URL(server.declaration.url).href,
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
