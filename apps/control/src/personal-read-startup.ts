import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { fastmailRead, type FastmailReadBinding } from "./fastmail-read.ts";

const variable = "OVERSEER_FASTMAIL_READ_CONFIG";
const maxConfigBytes = 4096;
/** Files that hold another route's grant. Overseer's Fastmail grant must be its own. */
const otherCredentials = [
  "OVERSEER_BRAIN_CREDENTIALS",
  "OVERSEER_OLLAMA_CREDENTIALS",
  "OVERSEER_ANTHROPIC_CREDENTIALS",
  "OVERSEER_T3_CREDENTIAL",
  "OVERSEER_CODING_T3_CREDENTIAL",
  "OVERSEER_PORTABLE_READ_CONFIG",
] as const;

const id = z.string().regex(/^[A-Za-z0-9_-]{1,255}$/u);
const configSchema = z.strictObject({
  accountId: id,
  mailboxId: id,
  apiUrl: z.enum(["https://api.fastmail.com/jmap/api/", "https://jmap.fastmail.com/jmap/api/"]),
  token: z
    .string()
    .max(2048)
    .regex(/^[A-Za-z0-9._~+/-]+=*$/u),
});
type FastmailConfig = z.infer<typeof configSchema>;

type Dependencies = {
  fetch?: (url: string, init: RequestInit & { proxy: false }) => Promise<Response>;
};

class ConfigError extends Error {}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    // The parser's message can quote the file, and so the token.
    return undefined;
  }
}

/**
 * Reads only a private regular file owned by this user, without following a link to it or
 * waiting on a FIFO. Synchronous so authorization checks during a request can include it; a file
 * whose identity, size and times are unchanged since the last read is not parsed again.
 */
function configReader(path: string) {
  let cached: { key: string; config: FastmailConfig } | undefined;
  return (): FastmailConfig => {
    let descriptor: number;
    try {
      descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      throw new ConfigError("is missing, unreadable or a link");
    }
    try {
      const stats = fstatSync(descriptor, { bigint: true });
      if (
        !stats.isFile() ||
        stats.uid !== BigInt(process.getuid?.() ?? -1) ||
        (stats.mode & 0o077n) !== 0n ||
        stats.nlink !== 1n ||
        stats.size > maxConfigBytes
      )
        throw new ConfigError("must be a private (0600) regular file owned by this user");
      const key = [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(":");
      if (cached?.key === key) return cached.config;
      const buffer = Buffer.alloc(maxConfigBytes + 1);
      const length = readSync(descriptor, buffer, 0, buffer.length, 0);
      if (length > maxConfigBytes)
        throw new ConfigError("must be a private (0600) regular file owned by this user");
      const parsed = configSchema.safeParse(parseJson(buffer.subarray(0, length)));
      if (!parsed.success) throw new ConfigError("has invalid Fastmail read settings");
      cached = { key, config: parsed.data };
      return parsed.data;
    } finally {
      closeSync(descriptor);
    }
  };
}

/** The same path, or two names for one file. A path that cannot be inspected is not this file. */
function sameFile(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true;
  try {
    const [left, right] = [a, b].map((path) => statSync(path, { throwIfNoEntry: false }));
    return Boolean(left && right && left.dev === right.dev && left.ino === right.ino);
  } catch {
    return false;
  }
}

/**
 * The Fastmail subject read, only when the owner names a private config file holding the selected
 * account, mailbox and an Overseer-only API token. Every authorization check during a call reads
 * the file again, so removing, loosening or reselecting it revokes the read up to delivery.
 */
export function configureFastmailRead(
  environment: NodeJS.ProcessEnv,
  dependencies: Dependencies = {},
): FastmailReadBinding | undefined {
  const path = environment[variable] || undefined;
  if (path === undefined) return;
  if (!isAbsolute(path)) throw new Error(`${variable} must be an absolute path`);
  for (const other of otherCredentials) {
    const file = environment[other];
    if (file && sameFile(path, file)) throw new Error(`${variable} must not be ${other}`);
  }

  const readConfig = configReader(path);
  let selection: Omit<FastmailConfig, "token">;
  try {
    const { accountId, mailboxId, apiUrl } = readConfig();
    selection = { accountId, mailboxId, apiUrl };
  } catch (error) {
    throw new Error(`${variable} ${error instanceof ConfigError ? error.message : "is unusable"}`, {
      cause: error,
    });
  }
  const { accountId, mailboxId, apiUrl } = selection;
  const currentToken = () => {
    try {
      const current = readConfig();
      return current.accountId === accountId &&
        current.mailboxId === mailboxId &&
        current.apiUrl === apiUrl
        ? current.token
        : undefined;
    } catch {
      return;
    }
  };
  const read = fastmailRead(selection, {
    accessToken: async (signal) => (signal.aborted ? undefined : currentToken()),
    fetch: dependencies.fetch ?? fetch,
  });
  return {
    bind: (isAuthorized) =>
      read.bind(() => isAuthorized() === true && currentToken() !== undefined),
  };
}
