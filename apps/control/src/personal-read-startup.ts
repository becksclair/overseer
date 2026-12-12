import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { fastmailApiUrl, fastmailRead, type FastmailReadBinding } from "./fastmail-read.ts";
import { daemonToolScopeKey, type DaemonToolScope } from "./daemon-tool-approvals.ts";
import { googleCalendarMcpRead } from "./google-calendar-mcp.ts";
import {
  googleCalendarReadToolName,
  type GoogleCalendarReadBinding,
} from "./google-calendar-read.ts";
import { googleContactsRead, googleContactsReadToolName } from "./google-contacts-read.ts";

const fastmailVariable = "OVERSEER_FASTMAIL_READ_CONFIG";
const calendarVariable = "OVERSEER_GOOGLE_CALENDAR_READ_CONFIG";
const contactsVariable = "OVERSEER_GOOGLE_CONTACTS_READ_CONFIG";
/** Files that hold a route's grant. Each personal read's grant must be its own file. */
const credentialVariables = [
  fastmailVariable,
  calendarVariable,
  contactsVariable,
  "OVERSEER_BRAIN_CREDENTIALS",
  "OVERSEER_OLLAMA_CREDENTIALS",
  "OVERSEER_ANTHROPIC_CREDENTIALS",
  "OVERSEER_T3_CREDENTIAL",
  "OVERSEER_CODING_T3_CREDENTIAL",
  "OVERSEER_PORTABLE_READ_CONFIG",
] as const;

const emptyArguments = z.strictObject({});
const bearer = /^[A-Za-z0-9._~+/-]+=*$/u;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,255}$/u);
const fastmailSchema = z.strictObject({
  accountId: id,
  mailboxId: id,
  apiUrl: fastmailApiUrl,
  token: z.string().max(2048).regex(bearer),
});
const googleGrant = {
  clientId: z.string().regex(/^[A-Za-z0-9._-]{1,200}\.apps\.googleusercontent\.com$/u),
  clientSecret: z.string().regex(/^[A-Za-z0-9._~+/-]{1,256}$/u),
  refreshToken: z.string().regex(/^[A-Za-z0-9._~+/-]{1,2048}$/u),
};
type GoogleGrant = { clientId: string; clientSecret: string; refreshToken: string };
const calendarSchema = z.strictObject({
  ...googleGrant,
  calendarId: z
    .string()
    .max(1024)
    .regex(/^[^\s\p{Cc}]+$/u)
    .refine((value) => value !== "primary"),
});
// The adapter refuses system groups; this only bounds the shape.
const contactsSchema = z.strictObject({
  ...googleGrant,
  groupResourceName: z.string().regex(/^contactGroups\/[A-Za-z0-9_-]{1,128}$/u),
});
const maxGoogleConfigBytes = 8192;

/** The one Google endpoint for the refresh exchange, and the one scope each grant may hold. */
const tokenUrl = "https://oauth2.googleapis.com/token";
const calendarScope = "https://www.googleapis.com/auth/calendar.events.readonly";
const contactsScope = "https://www.googleapis.com/auth/contacts.readonly";
const maxTokenReplyBytes = 8192;
const tokenDeadlineMs = 5_000;
/** Refresh this long before Google's stated expiry, so a token never lapses during one read. */
const expiryMarginSeconds = 60;
const tokenReplySchema = z.object({
  access_token: z.string().max(4096).regex(bearer),
  expires_in: z.int().positive().max(86_400),
  token_type: z.literal("Bearer"),
  scope: z.string().max(1024),
});

type Fetch = (url: string, init: RequestInit & { proxy: false }) => Promise<Response>;
type Dependencies = { fetch?: Fetch };
/** `now` is a monotonic millisecond clock, so a wall-clock jump cannot extend a cached token. */
type GoogleDependencies = Dependencies & { now?: () => number };

class ConfigError extends Error {}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    // The parser's message can quote the input, and so a secret.
    return undefined;
  }
}

/**
 * Reads only a private regular file owned by this user, without following a link to it or
 * waiting on a FIFO. Synchronous so authorization checks during a request can include it; a file
 * whose identity, size and times are unchanged since the last read is not parsed again.
 */
function configReader<T>(path: string, schema: z.ZodType<T>, maxConfigBytes: number) {
  let cached: { key: string; config: T } | undefined;
  return (): T => {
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
      const parsed = schema.safeParse(parseJson(buffer.subarray(0, length)));
      if (!parsed.success) throw new ConfigError("has invalid settings");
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
 * The owner's private config named by `variable`, or nothing when it is unset. Startup refuses a
 * relative, unsafe or invalid file, or one that is also another route's credential, naming only
 * the variable. `current()` reads it again and is undefined once it is unusable or reselected.
 */
function ownerConfig<T>(
  environment: NodeJS.ProcessEnv,
  variable: (typeof credentialVariables)[number],
  schema: z.ZodType<T>,
  maxBytes: number,
  sameSelection: (initial: T, current: T) => boolean,
) {
  const path = environment[variable] || undefined;
  if (path === undefined) return;
  if (!isAbsolute(path)) throw new Error(`${variable} must be an absolute path`);
  for (const other of credentialVariables) {
    const file = environment[other];
    if (other !== variable && file && sameFile(path, file))
      throw new Error(`${variable} must not be ${other}`);
  }
  const read = configReader(path, schema, maxBytes);
  let initial: T;
  try {
    initial = read();
  } catch (error) {
    throw new Error(`${variable} ${error instanceof ConfigError ? error.message : "is unusable"}`, {
      cause: error,
    });
  }
  return {
    initial,
    current(): T | undefined {
      try {
        const config = read();
        return sameSelection(initial, config) ? config : undefined;
      } catch {
        return;
      }
    },
  };
}

/**
 * The Fastmail subject read, only when the owner names a private config file holding the selected
 * account, mailbox and an Overseer-only API token. Every authorization check during a call reads
 * the file again, so removing, loosening or reselecting it revokes the read up to delivery. A
 * rotated token is used from the next call.
 */
export function configureFastmailRead(
  environment: NodeJS.ProcessEnv,
  dependencies: Dependencies = {},
): FastmailReadBinding | undefined {
  const config = ownerConfig(
    environment,
    fastmailVariable,
    fastmailSchema,
    4096,
    (initial, current) =>
      current.accountId === initial.accountId &&
      current.mailboxId === initial.mailboxId &&
      current.apiUrl === initial.apiUrl,
  );
  if (!config) return;
  const { accountId, mailboxId, apiUrl } = config.initial;
  const read = fastmailRead(
    { accountId, mailboxId, apiUrl },
    {
      accessToken: async (signal) => (signal.aborted ? undefined : config.current()?.token),
      fetch: dependencies.fetch ?? fetch,
    },
  );
  return {
    bind: (isAuthorized) =>
      read.bind(() => isAuthorized() === true && config.current() !== undefined),
  };
}

async function readTokenReply(response: Response, signal: AbortSignal) {
  if (
    signal.aborted ||
    response.status !== 200 ||
    response.redirected ||
    (response.url !== "" && response.url !== tokenUrl) ||
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
      "application/json" ||
    !response.body
  ) {
    void response.body?.cancel().catch(() => undefined);
    return;
  }
  const reader = response.body.getReader();
  const stop = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const bytes = new Uint8Array(maxTokenReplyBytes);
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      if (done) break;
      if (value.byteLength > maxTokenReplyBytes - length) return;
      bytes.set(value, length);
      length += value.byteLength;
    }
    return tokenReplySchema.safeParse(parseJson(bytes.subarray(0, length))).data;
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
    reader.releaseLock();
  }
}

/**
 * Access tokens for one owner grant that may hold only `scope`, exchanged at Google's fixed token
 * endpoint and kept in memory only. `current()` is the grant while it still matches startup; a
 * token whose exchange overlapped any rewrite of the file is discarded.
 */
function googleTokens<T extends GoogleGrant>(
  current: () => T | undefined,
  scope: string,
  dependencies: GoogleDependencies,
) {
  const fetchTokens = dependencies.fetch ?? fetch;
  const now = dependencies.now ?? (() => performance.now());
  let cached: { token: string; until: number } | undefined;
  return {
    /** Google may reject a cached token before its stated expiry; exchange afresh next time. */
    drop: () => void (cached = undefined),
    async accessToken(signal: AbortSignal) {
      const grant = current();
      if (!grant || signal.aborted) return;
      if (cached && now() < cached.until) return cached.token;
      cached = undefined;
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(tokenDeadlineMs)]);
      try {
        const response = await fetchTokens(tokenUrl, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            client_id: grant.clientId,
            client_secret: grant.clientSecret,
            refresh_token: grant.refreshToken,
          }).toString(),
          signal: requestSignal,
          redirect: "error",
          proxy: false,
          credentials: "omit",
          cache: "no-store",
        });
        const reply = await readTokenReply(response, requestSignal);
        if (!reply || requestSignal.aborted || current() !== grant) return;
        const scopes = reply.scope.split(" ").filter(Boolean);
        if (scopes.length !== 1 || scopes[0] !== scope) return;
        if (reply.expires_in > expiryMarginSeconds)
          cached = {
            token: reply.access_token,
            until: now() + (reply.expires_in - expiryMarginSeconds) * 1000,
          };
        return reply.access_token;
      } catch {
        return;
      }
    },
  };
}

const sameGoogleGrant = (initial: GoogleGrant, current: GoogleGrant) =>
  current.clientId === initial.clientId &&
  current.clientSecret === initial.clientSecret &&
  current.refreshToken === initial.refreshToken;

/**
 * The selected Calendar read, only when the owner names a private config file holding an
 * Overseer-owned OAuth client, a refresh token granted only the read-only events scope, and the
 * selected calendar. Overseer never runs the consent flow. While the file is unusable or differs
 * from its startup grant and selection, the read is revoked up to delivery. Each binding allows
 * one read.
 */
export function configureGoogleCalendarRead(
  environment: NodeJS.ProcessEnv,
  dependencies: GoogleDependencies = {},
): GoogleCalendarReadBinding | undefined {
  const config = ownerConfig(
    environment,
    calendarVariable,
    calendarSchema,
    maxGoogleConfigBytes,
    (initial, current) =>
      sameGoogleGrant(initial, current) && current.calendarId === initial.calendarId,
  );
  if (!config) return;
  const { current } = config;
  const tokens = googleTokens(current, calendarScope, dependencies);
  const read = googleCalendarMcpRead(config.initial.calendarId, {
    accessToken: tokens.accessToken,
    fetch: dependencies.fetch ?? fetch,
  });
  return {
    bind(isAuthorized) {
      const binding = read.bind(() => isAuthorized() === true && current() !== undefined);
      let attempted = false;
      return {
        tools: binding.tools,
        async invoke(name, args, call) {
          // A malformed request is refused by the adapter without using this binding's read.
          const request = name === googleCalendarReadToolName && emptyArguments.safeParse(args);
          if (!request || !request.success) return binding.invoke(name, args, call);
          // The service's Calendar result type admits only the adapter's own denials.
          if (attempted)
            return { kind: "denied", reason: "Calendar read is no longer authorized" } as const;
          attempted = true;
          const result = await binding.invoke(name, args, call);
          if (result.kind === "unavailable") tokens.drop();
          return result;
        },
      } satisfies OperatorToolBinding;
    },
  };
}

/** Past this many attempted dispatches, those no longer authorized are forgotten. */
const maxRememberedDispatches = 1024;

/** The startup Contacts read: a binding only for the owner's prefix, once per dispatch scope. */
export type GoogleContactsStartupBinding = {
  bind(
    expected: DaemonToolScope,
    isAuthorized: () => boolean,
    selectedPrefix?: string,
  ): OperatorToolBinding | undefined;
};

/**
 * The selected-group Contacts read, only when the owner names a private config file holding an
 * Overseer-owned OAuth client, a refresh token granted only contacts.readonly (not the Calendar
 * grant's), and the selected group. A binding exists only for a valid name prefix the owner chose
 * for that dispatch, and each dispatch gets one read however often it is bound. While the file is
 * unusable or differs from its startup grant and group, the read is revoked up to delivery.
 * Reuse of the Calendar grant is checked against the Calendar file at startup; afterwards a changed
 * refresh token in either file revokes that route.
 */
export function configureGoogleContactsRead(
  environment: NodeJS.ProcessEnv,
  dependencies: GoogleDependencies = {},
): GoogleContactsStartupBinding | undefined {
  const config = ownerConfig(
    environment,
    contactsVariable,
    contactsSchema,
    maxGoogleConfigBytes,
    (initial, current) =>
      sameGoogleGrant(initial, current) && current.groupResourceName === initial.groupResourceName,
  );
  if (!config) return;
  const calendarPath = environment[calendarVariable];
  if (calendarPath) {
    let calendar: z.infer<typeof calendarSchema> | undefined;
    try {
      calendar = configReader(calendarPath, calendarSchema, maxGoogleConfigBytes)();
    } catch {
      // Calendar startup reports its own file; an unusable one holds no grant to share.
    }
    if (calendar?.refreshToken === config.initial.refreshToken)
      throw new Error(`${contactsVariable} must not reuse the ${calendarVariable} grant`);
  }
  const { current } = config;
  const tokens = googleTokens(current, contactsScope, dependencies);
  let read: ReturnType<typeof googleContactsRead>;
  try {
    read = googleContactsRead(
      { groupResourceName: config.initial.groupResourceName },
      { accessToken: tokens.accessToken, fetch: dependencies.fetch ?? fetch },
    );
  } catch (error) {
    // The adapter refuses system groups such as myContacts.
    throw new Error(`${contactsVariable} has invalid settings`, { cause: error });
  }
  /** Each attempted dispatch scope, with whether it is still authorized. */
  const attempted = new Map<string, () => boolean>();
  const remember = (key: string, isAuthorized: () => boolean) => {
    attempted.set(key, isAuthorized);
    if (attempted.size <= maxRememberedDispatches) return;
    // A still-authorized scope is never forgotten, so it cannot regain its read.
    for (const [old, authorized] of attempted)
      if (!authorized()) {
        attempted.delete(old);
        if (attempted.size <= maxRememberedDispatches) return;
      }
  };
  return {
    bind(
      expected: DaemonToolScope,
      isAuthorized: () => boolean,
      selectedPrefix?: string,
    ): OperatorToolBinding | undefined {
      const key = daemonToolScopeKey(expected);
      if (selectedPrefix === undefined || attempted.has(key)) return;
      let binding: OperatorToolBinding;
      try {
        binding = read.bind(
          selectedPrefix,
          () => isAuthorized() === true && current() !== undefined,
        );
      } catch {
        return;
      }
      return {
        tools: binding.tools,
        async invoke(name, args, call) {
          // A malformed request is refused by the adapter without using this dispatch's read.
          const request = name === googleContactsReadToolName && emptyArguments.safeParse(args);
          if (!request || !request.success) return binding.invoke(name, args, call);
          if (attempted.has(key))
            return { kind: "denied", reason: "Contacts read already attempted" };
          remember(key, isAuthorized);
          const result = await binding.invoke(name, args, call);
          // The adapter is typed as a generic tool binding; its results are tagged by kind.
          if ((result as { kind?: unknown }).kind === "unavailable") tokens.drop();
          return result;
        },
      };
    },
  };
}
