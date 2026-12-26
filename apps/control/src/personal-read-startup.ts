import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { fastmailApiUrl, fastmailRead, type FastmailReadBinding } from "./fastmail-read.ts";
import { daemonToolScopeKey, type DaemonToolScope } from "./daemon-tool-approvals.ts";
import { googleCalendarMcpRead } from "./google-calendar-mcp.ts";
import {
  calendarReadOnce,
  googleCalendarReadToolName,
  unreadCalendar,
  type GoogleCalendarReadBinding,
} from "./google-calendar-read.ts";
import { googleContactsRead, googleContactsReadToolName } from "./google-contacts-read.ts";
import { googleDriveRead, type GoogleDriveReadBinding } from "./google-drive-read.ts";
import { gmailLabelRead, type GmailLabelReadBinding } from "./gmail-label-read.ts";
import { phoneCalendarTools } from "./phone-calendar-tools.ts";
import type { PhoneLineSettingsRecord } from "./phone-line-settings.ts";
import type { AsyncPersonalDataScrubber } from "./personal-data-scrubber.ts";

const fastmailVariable = "OVERSEER_FASTMAIL_READ_CONFIG";
const calendarVariable = "OVERSEER_GOOGLE_CALENDAR_READ_CONFIG";
const phoneCalendarVariable = "OVERSEER_PHONE_CALENDAR_CONFIG";
const contactsVariable = "OVERSEER_GOOGLE_CONTACTS_READ_CONFIG";
const driveVariable = "OVERSEER_GOOGLE_DRIVE_READ_CONFIG";
const gmailVariable = "OVERSEER_GOOGLE_GMAIL_READ_CONFIG";
/** Each Google read holds its own grant; no two may share a refresh token. */
const googleVariables = [
  calendarVariable,
  phoneCalendarVariable,
  contactsVariable,
  driveVariable,
  gmailVariable,
] as const;
/** Files that hold a route's grant. Each personal read's grant must be its own file. */
const credentialVariables = [
  fastmailVariable,
  ...googleVariables,
  "OVERSEER_BRAIN_CREDENTIALS",
  "OVERSEER_OLLAMA_CREDENTIALS",
  "OVERSEER_ANTHROPIC_CREDENTIALS",
  "OVERSEER_T3_CREDENTIAL",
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
const driveSchema = z.strictObject({ ...googleGrant, fileId: id });
// The adapter accepts only a user label in the reply; this bounds the configured id.
const gmailSchema = z.strictObject({
  ...googleGrant,
  labelId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
});
const maxGoogleConfigBytes = 8192;

/** The one Google endpoint for the refresh exchange, and the one scope each grant may hold. */
const tokenUrl = "https://oauth2.googleapis.com/token";
const calendarScope = "https://www.googleapis.com/auth/calendar.events.readonly";
const phoneCalendarScope = "https://www.googleapis.com/auth/calendar";
const contactsScope = "https://www.googleapis.com/auth/contacts.readonly";
const driveScope = "https://www.googleapis.com/auth/drive.file";
const gmailScope = "https://www.googleapis.com/auth/gmail.metadata";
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
  let isRefused = false;
  return {
    /** Whether Google turned the last exchange down, so that only a new sign-in helps. */
    refused: () => isRefused,
    /** Google may reject a cached token before its stated expiry; exchange afresh next time. */
    drop: () => void (cached = undefined),
    async accessToken(signal: AbortSignal) {
      const grant = current();
      if (!grant || signal.aborted) return;
      if (cached && now() < cached.until) return cached.token;
      cached = undefined;
      isRefused = false;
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
        isRefused = response.status === 400 || response.status === 401;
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

const revokedCalendar = unreadCalendar(
  "failed because its sign-in or selection was changed or removed after Overseer started, and " +
    "Overseer has to be restarted to use another one",
);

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
      /** The request may still ask, so it is told that nothing was read, and why. */
      const isRevoked = () => isAuthorized() === true && current() === undefined;
      let attempted = false;
      return {
        tools: binding.tools,
        async invoke(name, args, call) {
          // A malformed request is refused by the adapter without using this binding's read.
          const request = name === googleCalendarReadToolName && emptyArguments.safeParse(args);
          if (!request || !request.success) return binding.invoke(name, args, call);
          if (isRevoked()) return revokedCalendar;
          if (attempted) return calendarReadOnce;
          attempted = true;
          const result = await binding.invoke(name, args, call);
          if (isRevoked()) return revokedCalendar;
          if (result.kind !== "unavailable") return result;
          tokens.drop();
          return tokens.refused()
            ? unreadCalendar("failed because Google refused the sign-in")
            : result;
        },
      } satisfies OperatorToolBinding;
    },
  };
}

/** Past this many remembered dispatches, those no longer authorized are forgotten. */
const maxRememberedDispatches = 1024;

/**
 * Per-dispatch state keyed by scope. A still-authorized scope is never forgotten, so it cannot
 * regain a read; past the cap, scopes that are no longer authorized are dropped oldest first.
 * A scope stays authorized while any run that bound it is, since a requeued run keeps the key.
 */
function dispatchRegistry<T>() {
  const entries = new Map<string, { value: T; isAuthorized: () => boolean }>();
  return {
    get: (key: string) => entries.get(key)?.value,
    set(key: string, value: T, isAuthorized: () => boolean) {
      const previous = entries.get(key)?.isAuthorized;
      entries.set(key, {
        value,
        isAuthorized: previous ? () => previous() || isAuthorized() : isAuthorized,
      });
      if (entries.size <= maxRememberedDispatches) return;
      for (const [old, entry] of entries)
        if (!entry.isAuthorized()) {
          entries.delete(old);
          if (entries.size <= maxRememberedDispatches) return;
        }
    },
  };
}

/**
 * Refuses a refresh token another Google read's file also holds. Checked against those files at
 * startup; afterwards a changed refresh token in any file revokes that route.
 */
function refuseSharedGrant(
  environment: NodeJS.ProcessEnv,
  variable: (typeof googleVariables)[number],
  refreshToken: string,
) {
  for (const other of googleVariables) {
    const path = environment[other];
    if (other === variable || !path) continue;
    let held: string | undefined;
    try {
      held = configReader(path, z.object({ refreshToken: z.string() }), maxGoogleConfigBytes)()
        .refreshToken;
    } catch {
      // That route's startup reports its own file; an unusable one holds no grant to share.
    }
    if (held === refreshToken) throw new Error(`${variable} must not reuse the ${other} grant`);
  }
}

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
 * Overseer-owned OAuth client, a refresh token granted only contacts.readonly (no other Google
 * read's), and the selected group. A binding exists only for a valid name prefix the owner chose
 * for that dispatch, and each dispatch gets one read however often it is bound. While the file is
 * unusable or differs from its startup grant and group, the read is revoked up to delivery.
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
  refuseSharedGrant(environment, contactsVariable, config.initial.refreshToken);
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
  const attempted = dispatchRegistry<true>();
  return {
    bind(
      expected: DaemonToolScope,
      isAuthorized: () => boolean,
      selectedPrefix?: string,
    ): OperatorToolBinding | undefined {
      const key = daemonToolScopeKey(expected);
      if (selectedPrefix === undefined || !current()) return;
      if (attempted.get(key)) {
        attempted.set(key, true, isAuthorized);
        return;
      }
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
          if (attempted.get(key))
            return { kind: "denied", reason: "Contacts read already attempted" };
          attempted.set(key, true, isAuthorized);
          const result = await binding.invoke(name, args, call);
          // The adapter is typed as a generic tool binding; its results are tagged by kind.
          if ((result as { kind?: unknown }).kind === "unavailable") tokens.drop();
          return result;
        },
      };
    },
  };
}

/** A new config file is a new selection, even if the owner picks the same Doc again. */
export function configureGoogleDriveRead(
  environment: NodeJS.ProcessEnv,
  dependencies: GoogleDependencies = {},
): GoogleDriveReadBinding | undefined {
  const config = ownerConfig(
    environment,
    driveVariable,
    driveSchema,
    maxGoogleConfigBytes,
    (initial, current) => initial === current,
  );
  if (!config) return;
  refuseSharedGrant(environment, driveVariable, config.initial.refreshToken);
  const { current } = config;
  const tokens = googleTokens(current, driveScope, dependencies);
  // The account is pinned by this grant. No additional Google identity scope is needed.
  const accountId = crypto.randomUUID();
  const doc = { accountId, fileId: config.initial.fileId, revision: 1 };
  return googleDispatches(current, tokens, (expected) =>
    googleDriveRead(expected, {
      selection: () => (current() ? doc : undefined),
      async accessToken(requested, signal) {
        if (requested !== accountId) return;
        const token = await tokens.accessToken(signal);
        if (token) return { accountId, token };
      },
      fetch: dependencies.fetch ?? fetch,
    }),
  );
}

/**
 * The selected Gmail label's message counts, only when the owner names a private config file
 * holding an Overseer-owned OAuth client, a refresh token granted only gmail.metadata (no other
 * Google read's), and one user label. Each dispatch scope gets its own adapter instance, so it has
 * one read however often it is bound. While the file is unusable or differs from its startup grant
 * and label, the read is revoked up to delivery.
 */
export function configureGmailLabelRead(
  environment: NodeJS.ProcessEnv,
  dependencies: GoogleDependencies = {},
): GmailLabelReadBinding | undefined {
  const config = ownerConfig(
    environment,
    gmailVariable,
    gmailSchema,
    maxGoogleConfigBytes,
    (initial, current) => sameGoogleGrant(initial, current) && current.labelId === initial.labelId,
  );
  if (!config) return;
  refuseSharedGrant(environment, gmailVariable, config.initial.refreshToken);
  const { current } = config;
  const { labelId } = config.initial;
  const tokens = googleTokens(current, gmailScope, dependencies);
  // The label is fixed for the process, so the selection revision never changes; a changed file
  // revokes it instead, and restoring the startup contents restores it, as for Calendar.
  const selection = () => (current() ? { labelId, revision: 1 } : undefined);
  return googleDispatches(current, tokens, (expected) =>
    gmailLabelRead(expected, {
      selection,
      accessToken: tokens.accessToken,
      fetch: dependencies.fetch ?? fetch,
    }),
  );
}

export type PhoneCalendarStartupBinding = {
  timeZone?: string | undefined;
  bind(
    phoneLine: Pick<PhoneLineSettingsRecord, "paCalendarName" | "paCalendarId">,
    isAuthorized: () => boolean,
    asyncScrubber?: AsyncPersonalDataScrubber,
  ): OperatorToolBinding | undefined;
};

const phoneCalendarConfigSchema = z.strictObject({
  ...googleGrant,
  calendars: z
    .array(
      z.strictObject({
        calendarId: z
          .string()
          .trim()
          .min(1)
          .max(1024)
          .regex(/^[^\s\p{Cc}/%]+$/u),
        isWork: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(16),
  workCalendarIds: z.array(z.string().trim().min(1).max(1024)).max(16).optional(),
  workDomains: z.array(z.string().trim().min(1).max(128)).max(16).optional(),
  workKeywords: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  defaultTimeZone: z.string().trim().min(1).max(128).optional(),
});

/**
 * SkyPhone calendar read + dedicated PA Calendar write binding (`OVERSEER_PHONE_CALENDAR_CONFIG`).
 * Dynamically receives `paCalendarName` / `paCalendarId` from Phone Line Settings per call.
 */
export function configurePhoneCalendarTools(
  environment: NodeJS.ProcessEnv,
  dependencies: GoogleDependencies = {},
): PhoneCalendarStartupBinding | undefined {
  const config = ownerConfig(
    environment,
    phoneCalendarVariable,
    phoneCalendarConfigSchema,
    maxGoogleConfigBytes,
    (initial, current) =>
      sameGoogleGrant(initial, current) &&
      JSON.stringify(initial.calendars) === JSON.stringify(current.calendars),
  );
  if (!config) return;
  refuseSharedGrant(environment, phoneCalendarVariable, config.initial.refreshToken);
  const { current } = config;
  const tokens = googleTokens(current, phoneCalendarScope, dependencies);
  return {
    timeZone: config.initial.defaultTimeZone,
    bind(phoneLine, isAuthorized, asyncScrubber) {
      const active = current();
      if (!active) return undefined;
      let binding: OperatorToolBinding;
      try {
        binding = phoneCalendarTools(
          {
            calendars: active.calendars,
            ...(active.workCalendarIds ? { workCalendarIds: active.workCalendarIds } : {}),
            ...(active.workDomains ? { workDomains: active.workDomains } : {}),
            ...(active.workKeywords ? { workKeywords: active.workKeywords } : {}),
            ...(active.defaultTimeZone ? { defaultTimeZone: active.defaultTimeZone } : {}),
            paCalendarName: phoneLine.paCalendarName,
            ...(phoneLine.paCalendarId ? { paCalendarId: phoneLine.paCalendarId } : {}),
            asyncScrubber,
          },
          {
            accessToken: tokens.accessToken,
            fetch: dependencies.fetch ?? fetch,
          },
        ).bind(() => isAuthorized() === true && current() !== undefined);
      } catch {
        return undefined;
      }
      return {
        tools: binding.tools,
        async invoke(name, args, call) {
          const result = await binding.invoke(name, args, call);
          if ((result as { kind?: unknown }).kind === "unavailable") tokens.drop();
          return result;
        },
      };
    },
  };
}

type DispatchRead = GoogleDriveReadBinding | GmailLabelReadBinding;

/** Rebinding a live dispatch shares the adapter's single attempt and token cache. */
function googleDispatches(
  current: () => GoogleGrant | undefined,
  tokens: { drop(): void },
  create: (expected: DaemonToolScope) => DispatchRead,
): DispatchRead {
  const reads = dispatchRegistry<DispatchRead>();
  return {
    bind(expected, isAuthorized) {
      const key = daemonToolScopeKey(expected);
      let read = reads.get(key);
      if (!read) {
        try {
          // The adapter reads the selection again and throws if the file changed in between.
          read = create(expected);
        } catch {
          return;
        }
      }
      reads.set(key, read, isAuthorized);
      const binding = read.bind(expected, () => isAuthorized() === true && current() !== undefined);
      if (!binding) return;
      return {
        tools: binding.tools,
        async invoke(name, args, call) {
          const result = await binding.invoke(name, args, call);
          // The adapter is typed as a generic tool binding; its results are tagged by kind.
          if ((result as { kind?: unknown }).kind === "unavailable") tokens.drop();
          return result;
        },
      };
    },
  };
}
