import {
  onePasswordPluginSecretRefsSchema,
  onePasswordPluginServerKeySchema,
  onePasswordSecretRefSchema,
  onePasswordSettingsSnapshotSchema,
  onePasswordSettingsUpdateSchema,
  onePasswordTestResponseSchema,
  type OnePasswordModeTestResult,
  type OnePasswordPlatform,
  type OnePasswordSettingsSnapshot,
  type OnePasswordSettingsUpdate,
  type OnePasswordTestResponse,
  type OnePasswordTokenStatus,
} from "@overseer/protocol";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type Stats,
} from "node:fs";
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import projectPackage from "../../../package.json";
import { note, protectText } from "./diagnostic-note.ts";
import { registerRuntimeSecret } from "./diagnostic-sanitize.ts";
import { loadOnePasswordSdk } from "./onepassword-sdk-loader.ts";
import type { LoginField, SavedLogin, SavedLogins } from "./saved-logins.ts";

export const OP_LIST_ITEMS_TOOL_NAME = "op_list_items";
export const OP_RESOLVE_SECRET_TOOL_NAME = "op_resolve_secret";
export const onePasswordToolNames = [OP_LIST_ITEMS_TOOL_NAME, OP_RESOLVE_SECRET_TOOL_NAME] as const;

const MAX_TOKEN_FILE_BYTES = 8 * 1024;
const MAX_CONFIG_FILE_BYTES = 32 * 1024;
const MAX_LISTED_ITEMS = 50;

export type OnePasswordAuthMode = "service_account" | "desktop_app";

export type OnePasswordErrorCode =
  | "disabled"
  | "invalid_reference"
  | "vault_denied"
  | "token_missing"
  | "token_insecure"
  | "desktop_unsupported"
  | "desktop_not_configured"
  | "hindsight_exclusion_failed"
  | "scrubber_failed"
  | "config_invalid"
  | "sdk_error";

export class OnePasswordError extends Error {
  constructor(
    readonly code: OnePasswordErrorCode,
    message: string,
    readonly status = 400,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "OnePasswordError";
  }
}

export type ParsedOnePasswordReference = {
  raw: string;
  vault: string;
  item: string;
  section?: string;
  field: string;
};

export type OnePasswordVaultSummary = {
  id: string;
  title: string;
};

export type OnePasswordItemSummary = {
  id: string;
  title: string;
  category: string;
  vaultId: string;
  tags?: string[];
  websites?: Array<{ url: string; label?: string; autofillBehavior?: string }>;
};

/** The parts of a whole item that a login is filled in from. */
export type OnePasswordItem = {
  fields: Array<{
    id: string;
    fieldType: string;
    value: string;
    details?: { type: string; content?: unknown };
  }>;
};

export type OnePasswordSdkClientLike = {
  secrets: {
    resolve(secretReference: string): Promise<string>;
  };
  vaults: {
    list(): Promise<OnePasswordVaultSummary[]>;
  };
  items: {
    list(vaultId: string): Promise<OnePasswordItemSummary[]>;
    get(vaultId: string, itemId: string): Promise<OnePasswordItem>;
  };
};

export type OnePasswordSdkLike = {
  DesktopAuth: new (accountName: string) => unknown;
  createClient(config: {
    auth: string | unknown;
    integrationName: string;
    integrationVersion: string;
  }): Promise<OnePasswordSdkClientLike>;
};

type PersistedOnePasswordConfig = {
  enabled: boolean;
  serviceAccountTokenPath: string;
  desktopAccountName: string | null;
  allowedServiceAccountVaults: string[];
  allowedDesktopVaults: string[];
  allowedPluginSecretRefs: Record<string, string[]>;
};

const persistedConfigSchema = z
  .object({
    enabled: z.boolean(),
    serviceAccountTokenPath: z.string().trim().min(1).max(512),
    desktopAccountName: z.string().trim().min(1).max(128).nullable(),
    allowedServiceAccountVaults: z.array(z.string().trim().min(1).max(128)).max(64),
    allowedDesktopVaults: z.array(z.string().trim().min(1).max(128)).max(64),
    allowedPluginSecretRefs: z
      .record(z.string().trim().min(3).max(160), z.array(z.string().trim().min(5).max(512)).max(32))
      .default({}),
  })
  .strict();

const listItemsInputSchema = z.strictObject({
  vault: z.string().trim().min(1).max(128).optional(),
  query: z.string().trim().min(1).max(128).optional(),
});

const resolveSecretInputSchema = z.strictObject({
  reference: z.string().trim().min(5).max(512),
});

export type TokenFileInspection =
  | {
      ok: true;
      status: "ok";
      message: null;
      token: string;
      resolvedPath: string;
    }
  | {
      ok: false;
      status: Exclude<OnePasswordTokenStatus, "ok">;
      message: string;
      resolvedPath: string;
    };

export type OnePasswordListedItem = {
  vault: string;
  authMode: OnePasswordAuthMode;
  id: string;
  title: string;
  category: string;
  tags: string[];
  urls: string[];
};

export type OnePasswordSecretPlaneOptions = {
  configPath?: string;
  defaultTokenPath?: string;
  platform?: NodeJS.Platform;
  sdkLoader?: () => Promise<OnePasswordSdkLike>;
  protectSecret?: (secret: string) => void;
  integrationVersion?: string;
};

export type OnePasswordToolBindingOptions = {
  isCurrent: () => boolean;
  /**
   * Must mark the current session/generation excluded from Hindsight capture.
   * Returning anything other than `true` (or throwing) fails closed before any secret is resolved.
   */
  onExcludeFromHindsight: () => boolean | Promise<boolean>;
  /**
   * Must register the resolved plaintext secret with live diagnostic/flight-recorder scrubbers
   * BEFORE the tool returns the value to the model.
   */
  onProtectSecret: (secret: string) => void;
  sessionId?: string;
};

function normalizePlatform(platform: NodeJS.Platform): OnePasswordPlatform {
  if (platform === "darwin" || platform === "linux" || platform === "win32") return platform;
  return "other";
}

function dedupeVaults(vaults: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of vaults) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function expandUserPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || /[\r\n\0]/u.test(trimmed)) {
    throw new OnePasswordError("config_invalid", "Invalid file path.");
  }
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  if (!isAbsolute(trimmed)) {
    throw new OnePasswordError(
      "config_invalid",
      "1Password token path must be an absolute path or start with ~/.",
    );
  }
  return resolve(trimmed);
}

/**
 * Parse a single `op://<vault>/<item>/<field>` or `op://<vault>/<item>/<section>/<field>` reference.
 * Rejects empty segments, extra path segments, and control characters.
 */
export function parseOnePasswordReference(reference: string): ParsedOnePasswordReference {
  const raw = reference.trim();
  if (!raw.startsWith("op://") || /[\r\n\0]/u.test(raw)) {
    throw new OnePasswordError(
      "invalid_reference",
      "Secret reference must use op://<vault>/<item>/<field> or op://<vault>/<item>/<section>/<field>.",
    );
  }
  const body = raw.slice("op://".length);
  const queryIndex = body.indexOf("?");
  const pathPart = queryIndex >= 0 ? body.slice(0, queryIndex) : body;
  const queryPart = queryIndex >= 0 ? body.slice(queryIndex + 1) : undefined;
  if (queryPart !== undefined && !/^[A-Za-z0-9_=-]+(?:&[A-Za-z0-9_=-]+)*$/u.test(queryPart)) {
    throw new OnePasswordError("invalid_reference", "Invalid query attribute in op:// reference.");
  }

  const segments = pathPart.split("/");
  if (segments.length !== 3 && segments.length !== 4) {
    throw new OnePasswordError(
      "invalid_reference",
      "Secret reference must contain 3 or 4 segments: op://<vault>/<item>[/<section>]/<field>.",
    );
  }
  for (const segment of segments) {
    if (segment.trim().length === 0) {
      throw new OnePasswordError(
        "invalid_reference",
        "Secret reference contains an empty segment.",
      );
    }
  }
  const [vault, item, third, fourth] = segments;
  return {
    raw,
    vault: vault!,
    item: item!,
    ...(fourth !== undefined ? { section: third!, field: fourth } : { field: third! }),
  };
}

function dedupePluginSecretRefs(
  raw: Readonly<Record<string, readonly string[]>>,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [serverKey, refs] of Object.entries(raw)) {
    const trimmedKey = serverKey.trim();
    if (!trimmedKey) continue;
    const seen = new Set<string>();
    const normalizedRefs: string[] = [];
    for (const ref of refs) {
      const parsed = parseOnePasswordReference(ref);
      if (seen.has(parsed.raw)) continue;
      seen.add(parsed.raw);
      normalizedRefs.push(parsed.raw);
    }
    if (normalizedRefs.length > 0) out[trimmedKey] = normalizedRefs;
  }
  return out;
}

function isWithinDirectory(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

const OP_PREFIX_BOUNDARY = /(?<![A-Za-z0-9+.-])op:\/\//iu;
const OP_REFERENCE_GLOBAL = /(?<![A-Za-z0-9+.-])op:\/\/[^\s"'`]*/giu;

/** Fast check for any `op://` marker in a header or environment value. */
export function containsOnePasswordReference(value: string): boolean {
  return OP_PREFIX_BOUNDARY.test(value);
}

/**
 * The value with every reference replaced by a marker, for comparing everything around them.
 * A value whose references cannot be read is returned as it is.
 */
export function maskOnePasswordReferences(value: string): string {
  let references: MatchedOnePasswordReference[];
  try {
    references = extractOnePasswordReferences(value);
  } catch {
    return value;
  }
  let masked = "";
  let from = 0;
  for (const { start, end } of references) {
    masked += `${value.slice(from, start)}op://`;
    from = end;
  }
  return masked + value.slice(from);
}

export type MatchedOnePasswordReference = {
  raw: string;
  start: number;
  end: number;
  parsed: ParsedOnePasswordReference;
};

/**
 * Extract all `op://...` references from a plugin header or environment variable string.
 * Fails closed if an `op://` prefix is present with invalid syntax.
 */
export function extractOnePasswordReferences(value: string): MatchedOnePasswordReference[] {
  const firstIdx = value.search(OP_PREFIX_BOUNDARY);
  if (firstIdx < 0) return [];
  const hasSecond = OP_PREFIX_BOUNDARY.test(value.slice(firstIdx + 5));
  if (!hasSecond && (firstIdx === 0 || /^[A-Za-z0-9._-]+\s+$/u.test(value.slice(0, firstIdx)))) {
    const raw = value.slice(firstIdx).trimEnd();
    return [
      { raw, start: firstIdx, end: firstIdx + raw.length, parsed: parseOnePasswordReference(raw) },
    ];
  }

  const matches: MatchedOnePasswordReference[] = [];
  for (const match of value.matchAll(OP_REFERENCE_GLOBAL)) {
    const raw = match[0];
    const start = match.index ?? 0;
    const parsed = parseOnePasswordReference(raw);
    matches.push({ raw, start, end: start + raw.length, parsed });
  }
  if (matches.length === 0) {
    throw new OnePasswordError("invalid_reference", "Malformed op:// secret reference.");
  }
  return matches;
}

function checkParentDirectorySecurity(parentPath: string, isPosix: boolean): string | null {
  if (!isPosix) return null;
  let parentStats: Stats;
  try {
    parentStats = lstatSync(parentPath);
  } catch {
    return "Parent directory does not exist or cannot be inspected.";
  }
  if (!parentStats.isDirectory() || parentStats.isSymbolicLink()) {
    return "Token file parent directory must be a real directory, not a symlink.";
  }
  const currentUid = process.getuid?.();
  if (currentUid !== undefined && parentStats.uid !== currentUid) {
    return "Token file parent directory must be owned by the current user.";
  }
  if ((parentStats.mode & 0o022) !== 0) {
    return "Token file parent directory must not be group- or world-writable (use 0700).";
  }
  return null;
}

/**
 * Inspect and read a Service Account token file using TOCTOU-safe `O_NOFOLLOW | O_NONBLOCK` + `fstatSync`.
 * Rejects symlinks, hardlinks, FIFOs, group/world-readable files, and unsafe parent directories.
 */
export function inspectServiceAccountTokenFile(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): TokenFileInspection {
  let resolvedPath: string;
  try {
    resolvedPath = expandUserPath(rawPath);
  } catch (error) {
    return {
      ok: false,
      status: "unreadable",
      message: error instanceof Error ? error.message : "Invalid token file path.",
      resolvedPath: rawPath,
    };
  }

  const isPosix = platform !== "win32";
  let fd: number;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(resolvedPath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        ok: false,
        status: "missing",
        message: "Service Account token file does not exist.",
        resolvedPath,
      };
    }
    if (code === "ELOOP") {
      return {
        ok: false,
        status: "not_regular_file",
        message: "Service Account token file cannot be a symbolic link.",
        resolvedPath,
      };
    }
    return {
      ok: false,
      status: "unreadable",
      message: `Cannot open Service Account token file (${code ?? "unknown"}).`,
      resolvedPath,
    };
  }

  try {
    const stats = fstatSync(fd, { bigint: true });
    if (!stats.isFile() || stats.nlink !== 1n) {
      return {
        ok: false,
        status: "not_regular_file",
        message: "Service Account token file must be a single-link regular file.",
        resolvedPath,
      };
    }
    if (isPosix) {
      const currentUid = process.getuid?.();
      if (currentUid !== undefined && stats.uid !== BigInt(currentUid)) {
        return {
          ok: false,
          status: "insecure_permissions",
          message: "Service Account token file must be owned by the current user.",
          resolvedPath,
        };
      }
      if ((stats.mode & 0o077n) !== 0n) {
        return {
          ok: false,
          status: "insecure_permissions",
          message: "Service Account token file must be owner-only (chmod 600).",
          resolvedPath,
        };
      }
      const parentProblem = checkParentDirectorySecurity(dirname(resolvedPath), true);
      if (parentProblem) {
        return {
          ok: false,
          status: "insecure_permissions",
          message: parentProblem,
          resolvedPath,
        };
      }
    }
    if (stats.size > BigInt(MAX_TOKEN_FILE_BYTES)) {
      return {
        ok: false,
        status: "unreadable",
        message: "Service Account token file exceeds maximum allowed size.",
        resolvedPath,
      };
    }

    const buffer = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_TOKEN_FILE_BYTES) {
      return {
        ok: false,
        status: "unreadable",
        message: "Service Account token file exceeds maximum allowed size.",
        resolvedPath,
      };
    }
    const rawContent = new TextDecoder("utf-8", { fatal: true }).decode(
      buffer.subarray(0, bytesRead),
    );
    const token = rawContent.trim();
    if (!token) {
      return {
        ok: false,
        status: "empty",
        message: "Service Account token file is empty.",
        resolvedPath,
      };
    }
    if (/[\r\n\0]/u.test(token)) {
      return {
        ok: false,
        status: "unreadable",
        message: "Service Account token file must contain a single-line token.",
        resolvedPath,
      };
    }
    return {
      ok: true,
      status: "ok",
      message: null,
      token,
      resolvedPath,
    };
  } catch {
    return {
      ok: false,
      status: "unreadable",
      message: "Service Account token file could not be read as UTF-8.",
      resolvedPath,
    };
  } finally {
    closeSync(fd);
  }
}

async function writeFileAtomic0600(
  targetPath: string,
  content: string,
  platform: NodeJS.Platform,
): Promise<void> {
  const isPosix = platform !== "win32";
  const parent = dirname(targetPath);
  await mkdir(parent, { recursive: true, mode: 0o700 });

  if (isPosix) {
    const parentProblem = checkParentDirectorySecurity(parent, true);
    if (parentProblem) {
      throw new OnePasswordError("token_insecure", parentProblem, 400);
    }
  }

  try {
    const existing = await lstat(targetPath);
    if (!existing.isFile() || existing.isSymbolicLink()) {
      throw new OnePasswordError(
        "token_insecure",
        "Refusing to overwrite a symlink or non-regular file.",
        400,
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if (error instanceof OnePasswordError) throw error;
      throw new OnePasswordError("config_invalid", "Could not inspect target file.", 400);
    }
  }

  const tempPath = join(parent, `.tmp-op-${process.pid}-${randomBytes(8).toString("hex")}`);
  const flags =
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(tempPath, flags, 0o600);
  try {
    await handle.writeFile(content, { encoding: "utf8" });
    if (isPosix) await handle.chmod(0o600);
    await handle.sync().catch(() => undefined);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
  await handle.close();
  if (isPosix) await chmod(tempPath, 0o600);
  try {
    await rename(tempPath, targetPath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function tokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function sanitizeErrorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const clean = raw.replace(/\s+/gu, " ").trim();
  if (!clean) return fallback;
  return clean.length > 300 ? `${clean.slice(0, 297)}...` : clean;
}

/**
 * Dual-auth 1Password secret plane backed by `@1password/sdk@0.6.0`.
 *
 * - Path 1 (silent plugin/MCP `op://` injection): Service Account ONLY, allowlisted SA vaults ONLY.
 * - Path 2 (explicit foreground Kate tools): vault-allowlisted across Service Account + optional
 *   macOS Desktop App auth, with mandatory Hindsight exclusion and live scrubber registration.
 */
export class OnePasswordSecretPlane {
  readonly #configPath: string;
  readonly #defaultTokenPath: string;
  readonly #platform: NodeJS.Platform;
  readonly #sdkLoader: () => Promise<OnePasswordSdkLike>;
  readonly #protectSecret: (secret: string) => void;
  readonly #integrationVersion: string;

  #cachedConfig?: PersistedOnePasswordConfig;
  #serviceAccountClient?: { digest: string; promise: Promise<OnePasswordSdkClientLike> };
  #desktopClient?: { accountName: string; promise: Promise<OnePasswordSdkClientLike> };
  #mutationQueue: Promise<void> = Promise.resolve();

  constructor(options: OnePasswordSecretPlaneOptions = {}) {
    this.#configPath = options.configPath ?? join(homedir(), ".overseer", "onepassword.json");
    this.#defaultTokenPath =
      options.defaultTokenPath ?? join(homedir(), ".overseer", "1password-sa.token");
    this.#platform = options.platform ?? process.platform;
    this.#sdkLoader =
      options.sdkLoader ??
      (async () => (await loadOnePasswordSdk()) as unknown as OnePasswordSdkLike);
    this.#protectSecret =
      options.protectSecret ??
      ((secret: string) => {
        registerRuntimeSecret(secret);
        protectText(secret);
      });
    this.#integrationVersion = options.integrationVersion ?? projectPackage.version;
  }

  get configPath(): string {
    return this.#configPath;
  }

  get defaultTokenPath(): string {
    return this.#defaultTokenPath;
  }

  get desktopAuthSupported(): boolean {
    return this.#platform === "darwin";
  }

  #defaultConfig(): PersistedOnePasswordConfig {
    return {
      enabled: false,
      serviceAccountTokenPath: this.#defaultTokenPath,
      desktopAccountName: null,
      allowedServiceAccountVaults: [],
      allowedDesktopVaults: [],
      allowedPluginSecretRefs: {},
    };
  }

  #assertAllowedTokenPath(rawPath: string): string {
    const resolved = expandUserPath(rawPath);
    const allowedRoots = [
      dirname(this.#configPath),
      dirname(this.#defaultTokenPath),
      join(homedir(), ".overseer"),
    ];
    const inAllowedRoot = allowedRoots.some((root) => isWithinDirectory(root, resolved));
    const fileName = basename(resolved);
    if (!inAllowedRoot || !fileName.endsWith(".token") || fileName === ".token") {
      throw new OnePasswordError(
        "config_invalid",
        "Service Account token path must be a *.token file inside the Overseer state directory or ~/.overseer.",
        400,
      );
    }
    return resolved;
  }

  /** Load non-secret persisted settings from the `0600` JSON config file. Never stores tokens. */
  async loadConfig(): Promise<PersistedOnePasswordConfig> {
    if (this.#cachedConfig) return structuredClone(this.#cachedConfig);
    try {
      const stats = await lstat(this.#configPath);
      if (!stats.isFile() || stats.isSymbolicLink()) {
        throw new OnePasswordError(
          "config_invalid",
          "1Password config file must be a regular non-symlink file.",
        );
      }
      if (this.#platform !== "win32" && (stats.mode & 0o077) !== 0) {
        throw new OnePasswordError(
          "config_invalid",
          "1Password config file must be owner-only (chmod 600).",
        );
      }
      if (stats.size > MAX_CONFIG_FILE_BYTES) {
        throw new OnePasswordError("config_invalid", "1Password config file is too large.");
      }
      const raw = JSON.parse(await readFile(this.#configPath, "utf8")) as unknown;
      const parsed = persistedConfigSchema.safeParse(raw);
      if (!parsed.success) {
        throw new OnePasswordError("config_invalid", "1Password config file has invalid settings.");
      }
      if (this.#cachedConfig) return structuredClone(this.#cachedConfig);
      this.#cachedConfig = {
        ...parsed.data,
        allowedServiceAccountVaults: dedupeVaults(parsed.data.allowedServiceAccountVaults),
        allowedDesktopVaults: dedupeVaults(parsed.data.allowedDesktopVaults),
        allowedPluginSecretRefs: dedupePluginSecretRefs(parsed.data.allowedPluginSecretRefs),
      };
      return structuredClone(this.#cachedConfig);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (this.#cachedConfig) return structuredClone(this.#cachedConfig);
        const defaults = this.#defaultConfig();
        this.#cachedConfig = defaults;
        return structuredClone(defaults);
      }
      if (error instanceof OnePasswordError) throw error;
      throw new OnePasswordError("config_invalid", "Could not read 1Password config file.");
    }
  }

  async #saveConfig(config: PersistedOnePasswordConfig): Promise<void> {
    const normalized: PersistedOnePasswordConfig = {
      enabled: config.enabled,
      serviceAccountTokenPath: config.serviceAccountTokenPath.trim(),
      desktopAccountName: config.desktopAccountName?.trim() || null,
      allowedServiceAccountVaults: dedupeVaults(config.allowedServiceAccountVaults),
      allowedDesktopVaults: dedupeVaults(config.allowedDesktopVaults),
      allowedPluginSecretRefs: dedupePluginSecretRefs(config.allowedPluginSecretRefs),
    };
    // Ensure configPath resolves cleanly and never includes token secrets.
    persistedConfigSchema.parse(normalized);
    await writeFileAtomic0600(
      this.#configPath,
      `${JSON.stringify(normalized, null, 2)}\n`,
      this.#platform,
    );
    this.#cachedConfig = normalized;
  }

  /** Atomically write the Service Account token file with owner-only `0600` permissions. */
  async writeServiceAccountToken(token: string, tokenPath?: string): Promise<string> {
    const trimmed = token.trim();
    if (!trimmed || /[\r\n\0]/u.test(trimmed)) {
      throw new OnePasswordError(
        "config_invalid",
        "Service Account token must be a non-empty single-line string.",
      );
    }
    const config = await this.loadConfig();
    const resolved = this.#assertAllowedTokenPath(tokenPath ?? config.serviceAccountTokenPath);
    this.#protectSecret(trimmed);
    await writeFileAtomic0600(resolved, `${trimmed}\n`, this.#platform);
    this.#serviceAccountClient = undefined;
    return resolved;
  }

  /** Remove the Service Account token file if present (never follows symlinks). */
  async clearServiceAccountToken(tokenPath?: string): Promise<void> {
    const config = await this.loadConfig();
    const resolved = this.#assertAllowedTokenPath(tokenPath ?? config.serviceAccountTokenPath);
    try {
      const stats = await lstat(resolved);
      if (!stats.isFile() || stats.isSymbolicLink()) {
        throw new OnePasswordError(
          "token_insecure",
          "Refusing to delete a symlink or non-regular token file.",
        );
      }
      await unlink(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        if (error instanceof OnePasswordError) throw error;
        throw new OnePasswordError(
          "config_invalid",
          "Could not remove Service Account token file.",
        );
      }
    }
    this.#serviceAccountClient = undefined;
  }

  /** Return the non-secret status snapshot safe for HTTP GET/PUT responses and UI rendering. */
  async snapshot(): Promise<OnePasswordSettingsSnapshot> {
    const config = await this.loadConfig();
    const inspection = inspectServiceAccountTokenFile(
      config.serviceAccountTokenPath,
      this.#platform,
    );
    if (inspection.ok) this.#protectSecret(inspection.token);
    return onePasswordSettingsSnapshotSchema.parse({
      enabled: config.enabled,
      platform: normalizePlatform(this.#platform),
      desktopAuthSupported: this.desktopAuthSupported,
      serviceAccountTokenPath: config.serviceAccountTokenPath,
      tokenConfigured: inspection.ok,
      tokenStatus: inspection.status,
      tokenStatusMessage: inspection.message,
      desktopAccountName: config.desktopAccountName,
      allowedServiceAccountVaults: config.allowedServiceAccountVaults,
      allowedDesktopVaults: config.allowedDesktopVaults,
      allowedPluginSecretRefs: config.allowedPluginSecretRefs,
    });
  }

  #runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#mutationQueue.then(fn, fn);
    this.#mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Return a defensive copy of currently authorized per-plugin `op://` references. */
  async listAllowedPluginSecretRefs(): Promise<Record<string, string[]>> {
    const config = await this.loadConfig();
    return structuredClone(config.allowedPluginSecretRefs);
  }

  /** Authorize or revoke a single `op://` secret reference for a plugin MCP server. */
  async setPluginSecretAllowed(
    plugin: string,
    server: string,
    reference: string,
    allowed: boolean,
  ): Promise<OnePasswordSettingsSnapshot> {
    return this.#runSerialized(async () => {
      const bindingKey = `${plugin}/${server}`;
      if (!onePasswordPluginServerKeySchema.safeParse(bindingKey).success) {
        throw new OnePasswordError(
          "config_invalid",
          `Invalid plugin server key "${bindingKey}".`,
          400,
        );
      }
      const trimmedRef = reference.trim();
      if (!onePasswordSecretRefSchema.safeParse(trimmedRef).success) {
        throw new OnePasswordError("invalid_reference", "Invalid 1Password secret reference.", 400);
      }
      if (allowed) {
        // Validate strict op://<vault>/<item>/<field> shape before persisting an allow entry.
        parseOnePasswordReference(trimmedRef);
      }
      const current = await this.loadConfig();
      const nextRefs: Record<string, string[]> = { ...current.allowedPluginSecretRefs };
      const existing = nextRefs[bindingKey] ?? [];
      if (allowed) {
        if (!existing.includes(trimmedRef)) {
          nextRefs[bindingKey] = [...existing, trimmedRef];
        }
      } else {
        const remaining = existing.filter((item) => item !== trimmedRef);
        if (remaining.length > 0) nextRefs[bindingKey] = remaining;
        else delete nextRefs[bindingKey];
      }
      const checked = onePasswordPluginSecretRefsSchema.safeParse(nextRefs);
      if (!checked.success) {
        throw new OnePasswordError(
          "config_invalid",
          checked.error.issues.map((issue) => issue.message).join("; ") ||
            "Invalid plugin secret bindings.",
          400,
        );
      }
      await this.#saveConfig({
        ...current,
        allowedPluginSecretRefs: dedupePluginSecretRefs(checked.data),
      });
      return this.snapshot();
    });
  }

  /**
   * Remove a plugin's authorized `op://` secret references, except for the servers in
   * `keepServers`. Uninstalling keeps none.
   */
  async revokePluginSecrets(
    plugin: string,
    keepServers: ReadonlySet<string> = new Set(),
  ): Promise<boolean> {
    return this.#runSerialized(async () => {
      const current = await this.loadConfig();
      const prefix = `${plugin}/`;
      const nextRefs: Record<string, string[]> = {};
      let removed = false;
      for (const [key, refs] of Object.entries(current.allowedPluginSecretRefs)) {
        if (key.startsWith(prefix) && !keepServers.has(key.slice(prefix.length))) removed = true;
        else nextRefs[key] = refs;
      }
      if (!removed) return false;
      try {
        await this.#saveConfig({
          ...current,
          allowedPluginSecretRefs: nextRefs,
        });
      } catch (error) {
        this.#cachedConfig = undefined;
        throw error;
      }
      return true;
    });
  }

  /** Update persisted settings and optionally write or clear the `0600` Service Account token file. */
  async updateSettings(rawUpdate: OnePasswordSettingsUpdate): Promise<OnePasswordSettingsSnapshot> {
    return this.#runSerialized(async () => {
      const parsed = onePasswordSettingsUpdateSchema.safeParse(rawUpdate);
      if (!parsed.success) {
        throw new OnePasswordError(
          "config_invalid",
          parsed.error.issues.map((issue) => issue.message).join("; ") ||
            "Invalid 1Password settings update.",
        );
      }
      const update = parsed.data;
      const current = await this.loadConfig();
      const nextTokenPath = update.serviceAccountTokenPath ?? current.serviceAccountTokenPath;
      this.#assertAllowedTokenPath(nextTokenPath);

      if (update.serviceAccountToken !== undefined) {
        await this.writeServiceAccountToken(update.serviceAccountToken, nextTokenPath);
      } else if (update.clearServiceAccountToken === true) {
        await this.clearServiceAccountToken(nextTokenPath);
      }

      let nextAllowedPluginSecretRefs = current.allowedPluginSecretRefs;
      if (update.allowedPluginSecretRefs !== undefined) {
        nextAllowedPluginSecretRefs = dedupePluginSecretRefs(update.allowedPluginSecretRefs);
      } else if (update.revokePluginSecret !== undefined) {
        const { serverKey, reference } = update.revokePluginSecret;
        const nextRefs: Record<string, string[]> = { ...current.allowedPluginSecretRefs };
        const existing = nextRefs[serverKey];
        if (existing) {
          const remaining = existing.filter((item) => item !== reference);
          if (remaining.length > 0) nextRefs[serverKey] = remaining;
          else delete nextRefs[serverKey];
        }
        nextAllowedPluginSecretRefs = nextRefs;
      }

      const nextConfig: PersistedOnePasswordConfig = {
        enabled: update.enabled ?? current.enabled,
        serviceAccountTokenPath: nextTokenPath,
        desktopAccountName:
          update.desktopAccountName !== undefined
            ? update.desktopAccountName
            : current.desktopAccountName,
        allowedServiceAccountVaults:
          update.allowedServiceAccountVaults !== undefined
            ? dedupeVaults(update.allowedServiceAccountVaults)
            : current.allowedServiceAccountVaults,
        allowedDesktopVaults:
          update.allowedDesktopVaults !== undefined
            ? dedupeVaults(update.allowedDesktopVaults)
            : current.allowedDesktopVaults,
        allowedPluginSecretRefs: nextAllowedPluginSecretRefs,
      };

      if (nextConfig.serviceAccountTokenPath !== current.serviceAccountTokenPath) {
        this.#serviceAccountClient = undefined;
      }
      if (nextConfig.desktopAccountName !== current.desktopAccountName) {
        this.#desktopClient = undefined;
      }
      await this.#saveConfig(nextConfig);
      return this.snapshot();
    });
  }

  async #getServiceAccountClient(): Promise<OnePasswordSdkClientLike> {
    const config = await this.loadConfig();
    const inspection = inspectServiceAccountTokenFile(
      config.serviceAccountTokenPath,
      this.#platform,
    );
    if (!inspection.ok) {
      const code: OnePasswordErrorCode =
        inspection.status === "missing" || inspection.status === "empty"
          ? "token_missing"
          : "token_insecure";
      throw new OnePasswordError(code, inspection.message, 400);
    }
    this.#protectSecret(inspection.token);
    const digest = tokenDigest(inspection.token);
    if (this.#serviceAccountClient?.digest === digest) {
      return this.#serviceAccountClient.promise;
    }
    const sdk = await this.#sdkLoader();
    const promise = sdk
      .createClient({
        auth: inspection.token,
        integrationName: "Overseer",
        integrationVersion: this.#integrationVersion,
      })
      .catch((error: unknown) => {
        if (this.#serviceAccountClient?.digest === digest) {
          this.#serviceAccountClient = undefined;
        }
        throw new OnePasswordError(
          "sdk_error",
          `1Password Service Account client failed: ${sanitizeErrorMessage(error, "authentication error")}`,
          502,
        );
      });
    this.#serviceAccountClient = { digest, promise };
    return promise;
  }

  async #getDesktopClient(): Promise<OnePasswordSdkClientLike> {
    if (this.#platform !== "darwin") {
      throw new OnePasswordError(
        "desktop_unsupported",
        "1Password Desktop App authentication is only supported on macOS.",
        400,
      );
    }
    const config = await this.loadConfig();
    const accountName = config.desktopAccountName?.trim();
    if (!accountName) {
      throw new OnePasswordError(
        "desktop_not_configured",
        "1Password Desktop App account name is not configured.",
        400,
      );
    }
    if (this.#desktopClient?.accountName === accountName) {
      return this.#desktopClient.promise;
    }
    const sdk = await this.#sdkLoader();
    const promise = sdk
      .createClient({
        auth: new sdk.DesktopAuth(accountName),
        integrationName: "Overseer",
        integrationVersion: this.#integrationVersion,
      })
      .catch((error: unknown) => {
        if (this.#desktopClient?.accountName === accountName) {
          this.#desktopClient = undefined;
        }
        throw new OnePasswordError(
          "sdk_error",
          `1Password Desktop App client failed: ${sanitizeErrorMessage(error, "desktop app unavailable")}`,
          502,
        );
      });
    this.#desktopClient = { accountName, promise };
    return promise;
  }

  /**
   * Path 1 — Host-side silent `op://` resolution for non-OAuth plugin/MCP headers and env.
   * Uses Service Account ONLY, enforces both `allowedServiceAccountVaults` and the owner's
   * per-plugin/server `allowedPluginSecretRefs` allowlist, and scrubs plaintext before returning.
   */
  async resolvePluginSecretReference(
    reference: string,
    serverId: { plugin: string; server: string },
  ): Promise<string> {
    const config = await this.loadConfig();
    if (!config.enabled) {
      throw new OnePasswordError(
        "disabled",
        "1Password secret plane is disabled; enable it in Settings to resolve plugin op:// references.",
      );
    }
    const parsed = parseOnePasswordReference(reference);
    if (!config.allowedServiceAccountVaults.includes(parsed.vault)) {
      throw new OnePasswordError(
        "vault_denied",
        `Vault "${parsed.vault}" is not in allowedServiceAccountVaults for plugin secret injection.`,
        403,
      );
    }
    const bindingKey = `${serverId.plugin}/${serverId.server}`;
    const authorizedRefs = config.allowedPluginSecretRefs[bindingKey] ?? [];
    if (!authorizedRefs.includes(parsed.raw)) {
      throw new OnePasswordError(
        "vault_denied",
        `Secret reference "${parsed.raw}" is not authorized in allowedPluginSecretRefs for "${bindingKey}".`,
        403,
      );
    }
    const client = await this.#getServiceAccountClient();
    let secret: string;
    try {
      secret = await client.secrets.resolve(parsed.raw);
    } catch (error) {
      throw new OnePasswordError(
        "sdk_error",
        `Failed to resolve plugin secret from vault "${parsed.vault}": ${sanitizeErrorMessage(error, "resolve failed")}`,
        502,
      );
    }
    this.#protectSecret(secret);
    return secret;
  }

  /**
   * Resolve all `op://...` references inside a plugin header or environment variable string
   * using Path 1 (Service Account only, per-plugin allowlisted). Keeps unresolved references
   * untouched when none are present.
   */
  async resolvePluginString(
    value: string,
    serverId: { plugin: string; server: string },
    onSecret?: (secret: string) => void,
  ): Promise<{ value: string; resolvedCount: number }> {
    const matches = extractOnePasswordReferences(value);
    if (matches.length === 0) return { value, resolvedCount: 0 };

    let cursor = 0;
    let output = "";
    for (const match of matches) {
      const secret = await this.resolvePluginSecretReference(match.raw, serverId);
      onSecret?.(secret);
      output += value.slice(cursor, match.start) + secret;
      cursor = match.end;
    }
    output += value.slice(cursor);
    return { value: output, resolvedCount: matches.length };
  }

  /** Determine which auth mode is authorized for a vault in Path 2 foreground Brain tools. */
  #routeForegroundVault(config: PersistedOnePasswordConfig, vault: string): OnePasswordAuthMode {
    if (config.allowedServiceAccountVaults.includes(vault)) {
      return "service_account";
    }
    if (config.allowedDesktopVaults.includes(vault)) {
      if (this.#platform !== "darwin") {
        throw new OnePasswordError(
          "desktop_unsupported",
          `Vault "${vault}" requires 1Password Desktop App auth, which is only supported on macOS.`,
        );
      }
      if (!config.desktopAccountName) {
        throw new OnePasswordError(
          "desktop_not_configured",
          `Vault "${vault}" is in allowedDesktopVaults, but no 1Password Desktop account name is configured.`,
        );
      }
      return "desktop_app";
    }
    throw new OnePasswordError(
      "vault_denied",
      `Vault "${vault}" is not allowlisted for 1Password access.`,
      403,
    );
  }

  /** Every allowlisted vault that this computer can read, with how. */
  #readableVaults(config: PersistedOnePasswordConfig) {
    const targets: Array<{ vault: string; mode: OnePasswordAuthMode }> = [];
    const saInspection = inspectServiceAccountTokenFile(
      config.serviceAccountTokenPath,
      this.#platform,
    );
    if (saInspection.ok) {
      for (const vault of config.allowedServiceAccountVaults) {
        targets.push({ vault, mode: "service_account" });
      }
    }
    if (this.#platform === "darwin" && config.desktopAccountName) {
      const seen = new Set(targets.map((entry) => entry.vault));
      for (const vault of config.allowedDesktopVaults) {
        if (!seen.has(vault)) targets.push({ vault, mode: "desktop_app" });
      }
    }
    if (targets.length === 0) {
      throw new OnePasswordError(
        "vault_denied",
        "No allowlisted 1Password vaults are configured and available.",
      );
    }
    return targets;
  }

  #client(mode: OnePasswordAuthMode) {
    return mode === "service_account" ? this.#getServiceAccountClient() : this.#getDesktopClient();
  }

  /**
   * The logins to fill in on web pages, from the allowlisted vaults. A value goes from here straight
   * into the page. No tool returns it, so the conversation stays in memory.
   */
  savedLogins(): SavedLogins {
    const places = new WeakMap<SavedLogin, { vaultId: string; mode: OnePasswordAuthMode }>();
    return {
      list: async () => {
        const config = await this.loadConfig();
        if (!config.enabled) {
          throw new OnePasswordError("disabled", "1Password secret plane is disabled.");
        }
        const perVault = await Promise.all(
          this.#readableVaults(config).map(async ({ vault: wanted, mode }) => {
            const client = await this.#client(mode);
            const vault = (await client.vaults.list()).find(
              ({ id, title }) => title === wanted || id === wanted,
            );
            if (!vault) return [];
            return (await client.items.list(vault.id)).map(({ id, title, websites = [] }) => {
              const login: SavedLogin = { id, title, vault: vault.title, websites };
              places.set(login, { vaultId: vault.id, mode });
              return login;
            });
          }),
        );
        return perVault.flat();
      },
      read: async (login, field) => {
        const place = places.get(login);
        if (!place) return;
        const client = await this.#client(place.mode);
        const value = loginValue(await client.items.get(place.vaultId, login.id), field);
        if (value && field !== "username") this.#protectSecret(value);
        return value;
      },
    };
  }

  /** Path 2 — Metadata-only item listing across allowlisted vaults (never returns secret values). */
  async listAllowlistedItems(
    options: {
      vault?: string;
      query?: string;
    } = {},
  ): Promise<{
    vaultsChecked: string[];
    items: OnePasswordListedItem[];
    truncated: boolean;
  }> {
    const config = await this.loadConfig();
    if (!config.enabled) {
      throw new OnePasswordError("disabled", "1Password secret plane is disabled.");
    }

    const vault = options.vault?.trim();
    const targets = vault
      ? [{ vault, mode: this.#routeForegroundVault(config, vault) }]
      : this.#readableVaults(config);

    const normalizedQuery = options.query?.trim().toLowerCase();
    const vaultsByMode = new Map<OnePasswordAuthMode, OnePasswordVaultSummary[]>();
    const clientByMode = new Map<OnePasswordAuthMode, OnePasswordSdkClientLike>();

    const getVaultsForMode = async (mode: OnePasswordAuthMode) => {
      const existing = vaultsByMode.get(mode);
      if (existing) return { client: clientByMode.get(mode)!, vaults: existing };
      const client =
        mode === "service_account"
          ? await this.#getServiceAccountClient()
          : await this.#getDesktopClient();
      const vaults = await client.vaults.list();
      clientByMode.set(mode, client);
      vaultsByMode.set(mode, vaults);
      return { client, vaults };
    };

    const items: OnePasswordListedItem[] = [];
    const vaultsChecked: string[] = [];
    let truncated = false;

    for (const target of targets) {
      const { client, vaults } = await getVaultsForMode(target.mode);
      const matchedVault = vaults.find(
        (entry) => entry.title === target.vault || entry.id === target.vault,
      );
      if (!matchedVault) continue;
      vaultsChecked.push(matchedVault.title);
      const listed = await client.items.list(matchedVault.id);
      for (const item of listed) {
        const tags = Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === "string") : [];
        const urls = Array.isArray(item.websites)
          ? item.websites
              .map((site) => site?.url)
              .filter((url): url is string => typeof url === "string" && url.length > 0)
          : [];
        if (normalizedQuery) {
          const haystack = [item.title, item.category, ...tags, ...urls].join(" ").toLowerCase();
          if (!haystack.includes(normalizedQuery)) continue;
        }
        if (items.length >= MAX_LISTED_ITEMS) {
          truncated = true;
          break;
        }
        items.push({
          vault: matchedVault.title,
          authMode: target.mode,
          id: item.id,
          title: item.title,
          category: item.category,
          tags,
          urls,
        });
      }
      if (truncated) break;
    }

    return { vaultsChecked, items, truncated };
  }

  /**
   * Path 2 — Explicit foreground secret retrieval.
   *
   * Security invariants:
   *  1. Enforces vault allowlist across Service Account and optional macOS Desktop App.
   *  2. Requires `onExcludeFromHindsight()` to succeed (`true`) BEFORE resolving; fails closed otherwise.
   *  3. Registers the resolved plaintext secret with BOTH `onProtectSecret` and the plane's own
   *     diagnostic/flight-recorder scrubber BEFORE returning; fails closed if registration throws.
   */
  async resolveForegroundSecret(
    reference: string,
    guards: {
      onExcludeFromHindsight: () => boolean | Promise<boolean>;
      onProtectSecret: (secret: string) => void;
    },
  ): Promise<{
    reference: string;
    vault: string;
    authMode: OnePasswordAuthMode;
    value: string;
  }> {
    const config = await this.loadConfig();
    if (!config.enabled) {
      throw new OnePasswordError("disabled", "1Password secret plane is disabled.");
    }
    const parsed = parseOnePasswordReference(reference);
    const authMode = this.#routeForegroundVault(config, parsed.vault);

    // Fail closed if Hindsight exclusion cannot be guaranteed BEFORE touching the secret.
    if (typeof guards.onExcludeFromHindsight !== "function") {
      throw new OnePasswordError(
        "hindsight_exclusion_failed",
        "Cannot resolve secret without a Hindsight exclusion guarantee.",
        500,
      );
    }
    let excluded = false;
    try {
      excluded = (await guards.onExcludeFromHindsight()) === true;
    } catch {
      excluded = false;
    }
    if (!excluded) {
      throw new OnePasswordError(
        "hindsight_exclusion_failed",
        "Refused secret resolution because Hindsight exclusion could not be confirmed.",
        500,
      );
    }

    const client =
      authMode === "service_account"
        ? await this.#getServiceAccountClient()
        : await this.#getDesktopClient();

    let secret: string;
    try {
      secret = await client.secrets.resolve(parsed.raw);
    } catch (error) {
      throw new OnePasswordError(
        "sdk_error",
        `Failed to resolve secret from vault "${parsed.vault}": ${sanitizeErrorMessage(error, "resolve failed")}`,
        502,
      );
    }

    // Fail closed if scrubber registration throws — never return unprotected plaintext.
    if (typeof guards.onProtectSecret !== "function") {
      throw new OnePasswordError(
        "scrubber_failed",
        "Cannot return secret without live diagnostic scrubber registration.",
        500,
      );
    }
    try {
      this.#protectSecret(secret);
      guards.onProtectSecret(secret);
    } catch {
      throw new OnePasswordError(
        "scrubber_failed",
        "Refused secret return because live diagnostic scrubber registration failed.",
        500,
      );
    }

    return {
      reference: parsed.raw,
      vault: parsed.vault,
      authMode,
      value: secret,
    };
  }

  /** Test both Service Account and Desktop App auth modes and count reachable allowlisted vaults. */
  async testConnection(): Promise<OnePasswordTestResponse> {
    const config = await this.loadConfig();

    const testMode = async (
      mode: OnePasswordAuthMode,
      allowlisted: string[],
    ): Promise<OnePasswordModeTestResult> => {
      if (mode === "service_account") {
        const inspection = inspectServiceAccountTokenFile(
          config.serviceAccountTokenPath,
          this.#platform,
        );
        if (!inspection.ok) {
          return {
            configured: inspection.status !== "missing",
            ok: false,
            reachableAllowlistedVaultCount: 0,
            allowlistedVaults: allowlisted,
            matchedVaults: [],
            missingVaults: allowlisted,
            error: inspection.message,
          };
        }
      } else {
        if (!config.desktopAccountName) {
          return {
            configured: false,
            ok: false,
            reachableAllowlistedVaultCount: 0,
            allowlistedVaults: allowlisted,
            matchedVaults: [],
            missingVaults: allowlisted,
            error: null,
          };
        }
        if (this.#platform !== "darwin") {
          return {
            configured: true,
            ok: false,
            reachableAllowlistedVaultCount: 0,
            allowlistedVaults: allowlisted,
            matchedVaults: [],
            missingVaults: allowlisted,
            error: "Desktop App authentication is only supported on macOS.",
          };
        }
      }

      try {
        const client =
          mode === "service_account"
            ? await this.#getServiceAccountClient()
            : await this.#getDesktopClient();
        const vaults = await client.vaults.list();
        const availableNames = new Set(vaults.flatMap((v) => [v.title, v.id]));
        const matchedVaults = allowlisted.filter((name) => availableNames.has(name));
        const missingVaults = allowlisted.filter((name) => !availableNames.has(name));
        return {
          configured: true,
          ok: true,
          reachableAllowlistedVaultCount: matchedVaults.length,
          allowlistedVaults: allowlisted,
          matchedVaults,
          missingVaults,
          error: null,
        };
      } catch (error) {
        return {
          configured: true,
          ok: false,
          reachableAllowlistedVaultCount: 0,
          allowlistedVaults: allowlisted,
          matchedVaults: [],
          missingVaults: allowlisted,
          error: sanitizeErrorMessage(error, "Connection test failed."),
        };
      }
    };

    const [serviceAccount, desktopApp] = await Promise.all([
      testMode("service_account", config.allowedServiceAccountVaults),
      testMode("desktop_app", config.allowedDesktopVaults),
    ]);

    const anyConfigured = serviceAccount.configured || desktopApp.configured;
    const ok =
      anyConfigured &&
      (!serviceAccount.configured || serviceAccount.ok) &&
      (!desktopApp.configured || desktopApp.ok);

    return onePasswordTestResponseSchema.parse({
      ok,
      enabled: config.enabled,
      serviceAccount,
      desktopApp,
    });
  }

  /**
   * Synchronous hint for whether foreground tools should be offered on this dispatch.
   * Uses the cached config if loaded, or checks the config file without throwing.
   */
  hasForegroundToolsConfigured(): boolean {
    if (this.#cachedConfig) {
      return (
        this.#cachedConfig.enabled &&
        (this.#cachedConfig.allowedServiceAccountVaults.length > 0 ||
          (this.desktopAuthSupported &&
            Boolean(this.#cachedConfig.desktopAccountName) &&
            this.#cachedConfig.allowedDesktopVaults.length > 0))
      );
    }
    return false;
  }

  /** Clear cached SDK clients on shutdown. */
  close(): void {
    this.#serviceAccountClient = undefined;
    this.#desktopClient = undefined;
  }
}

function loginValue({ fields }: OnePasswordItem, field: LoginField) {
  if (field !== "one_time_code") return fields.find(({ id }) => id === field)?.value || undefined;
  for (const { fieldType, details } of fields) {
    const code = (details?.content as { code?: unknown } | undefined)?.code;
    if (fieldType === "Totp" && typeof code === "string" && code) return code;
  }
}

/**
 * Create the foreground owner Brain tool binding (`op_list_items`, `op_resolve_secret`).
 *
 * MUST ONLY be bound to foreground owner Brain sessions — NEVER to untrusted plugin subagents.
 */
export function createOnePasswordToolBinding(
  plane: OnePasswordSecretPlane,
  options: OnePasswordToolBindingOptions,
): OperatorToolBinding {
  return {
    tools: [
      {
        name: OP_LIST_ITEMS_TOOL_NAME,
        description:
          "List item metadata (titles, categories, tags, URLs — never secret values) from allowlisted 1Password vaults.",
        inputSchema: listItemsInputSchema,
        validateRawArguments: true as const,
      },
      {
        name: OP_RESOLVE_SECRET_TOOL_NAME,
        description:
          "Resolve a 1Password secret reference (`op://<vault>/<item>/<field>` or `op://<vault>/<item>/<section>/<field>`) from an allowlisted vault. Excludes this session from Hindsight memory and scrubs the value from diagnostics.",
        inputSchema: resolveSecretInputSchema,
        validateRawArguments: true as const,
      },
    ],
    async invoke(name, rawArgs, call) {
      if (call.signal?.aborted || !options.isCurrent()) {
        return { kind: "denied", reason: "1Password tool binding is no longer active." };
      }

      if (name === OP_LIST_ITEMS_TOOL_NAME) {
        const parsed = listItemsInputSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return { kind: "denied", reason: "Invalid op_list_items arguments." };
        }
        try {
          const result = await plane.listAllowlistedItems(parsed.data);
          if (call.signal?.aborted || !options.isCurrent()) {
            return { kind: "denied", reason: "1Password tool binding is no longer active." };
          }
          note("onepassword.list_items", {
            ...(options.sessionId && { session: options.sessionId }),
            vaultsChecked: result.vaultsChecked,
            itemCount: result.items.length,
            truncated: result.truncated,
          });
          return { kind: "untrusted", source: "onepassword", data: result };
        } catch (error) {
          return {
            kind: "denied",
            reason:
              error instanceof OnePasswordError ? error.message : "Could not list 1Password items.",
          };
        }
      }

      if (name === OP_RESOLVE_SECRET_TOOL_NAME) {
        const parsed = resolveSecretInputSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { kind: "denied", reason: "Invalid op_resolve_secret arguments." };
        }
        try {
          const resolved = await plane.resolveForegroundSecret(parsed.data.reference, {
            onExcludeFromHindsight: options.onExcludeFromHindsight,
            onProtectSecret: options.onProtectSecret,
          });
          if (call.signal?.aborted || !options.isCurrent()) {
            return { kind: "denied", reason: "1Password tool binding is no longer active." };
          }
          note("onepassword.resolve_secret", {
            ...(options.sessionId && { session: options.sessionId }),
            vault: resolved.vault,
            authMode: resolved.authMode,
          });
          return {
            kind: "untrusted",
            source: "onepassword",
            data: {
              reference: resolved.reference,
              vault: resolved.vault,
              authMode: resolved.authMode,
              value: resolved.value,
            },
          };
        } catch (error) {
          return {
            kind: "denied",
            reason:
              error instanceof OnePasswordError
                ? error.message
                : "Could not resolve 1Password secret.",
          };
        }
      }

      return { kind: "denied", reason: `Unknown 1Password tool "${name}".` };
    },
  };
}
