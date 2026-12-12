import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";

export const fastmailReadToolName = "fastmail_search_subjects";
const sessionUrl = "https://api.fastmail.com/jmap/session";
const core = "urn:ietf:params:jmap:core";
const mail = "urn:ietf:params:jmap:mail";
const maxMatches = 5;
const maxSubjectCharacters = 160;
const maxReplyBytes = 256 * 1024;
const deadlineMs = 5_000;
const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,255}$/u);
const loneSurrogate = /\p{Surrogate}/u;
const inputSchema = z.strictObject({
  subject: z
    .string()
    .refine(
      (value) =>
        !loneSurrogate.test(value) && Buffer.byteLength(value) <= 128 && value.trim() !== "",
    ),
});
export const fastmailApiUrl = z.enum([
  "https://api.fastmail.com/jmap/api/",
  "https://jmap.fastmail.com/jmap/api/",
  "https://ams.api.fastmail.com/jmap/api/",
]);
const selectionSchema = z.strictObject({
  accountId: idSchema,
  mailboxId: idSchema,
  apiUrl: fastmailApiUrl,
});
const sessionSchema = z.object({
  apiUrl: z.string(),
  primaryAccounts: z.object({ [mail]: idSchema }),
  capabilities: z.object({ [core]: z.object({}), [mail]: z.object({}) }),
  accounts: z.record(
    idSchema,
    z.object({
      isPersonal: z.boolean(),
      accountCapabilities: z.object({ [mail]: z.object({}).optional() }),
    }),
  ),
});
const responseSchema = z.object({
  methodResponses: z.tuple([
    z.tuple([
      z.literal("Email/query"),
      z.object({
        accountId: idSchema,
        position: z.literal(0),
        ids: z.array(idSchema).max(maxMatches),
        limit: z.int().min(0).max(maxMatches).optional(),
      }),
      z.literal("search"),
    ]),
    z.tuple([
      z.literal("Email/get"),
      z.object({
        accountId: idSchema,
        list: z
          .array(
            z.object({
              id: idSchema,
              mailboxIds: z.record(idSchema, z.literal(true)),
              receivedAt: z.iso.datetime().max(35),
              subject: z
                .string()
                .refine((value) => !loneSurrogate.test(value))
                .nullable(),
            }),
          )
          .max(maxMatches),
        notFound: z.array(idSchema).max(maxMatches),
      }),
      z.literal("metadata"),
    ]),
  ]),
});

type Selection = z.infer<typeof selectionSchema>;
type Dependencies = {
  accessToken: (signal: AbortSignal) => Promise<string | undefined>;
  fetch: (url: string, init: RequestInit & { proxy: false }) => Promise<Response>;
};

const stale = { kind: "denied", reason: "Fastmail read is no longer authorized" } as const;
const unavailable = { kind: "unavailable", reason: "The Fastmail read was unavailable" } as const;
const failed = () => new Error(unavailable.reason);

function project(response: unknown, { accountId, mailboxId }: Selection) {
  const parsed = responseSchema.parse(response);
  const [[, query], [, get]] = parsed.methodResponses;
  const limit = query.limit ?? maxMatches;
  if (query.accountId !== accountId || get.accountId !== accountId || query.ids.length > limit)
    throw failed();

  const remaining = new Set(query.ids);
  if (remaining.size !== query.ids.length) throw failed();
  for (const id of get.notFound) {
    if (!remaining.delete(id)) throw failed();
  }
  for (const row of get.list) {
    if (!remaining.delete(row.id) || !Object.hasOwn(row.mailboxIds, mailboxId)) throw failed();
  }
  if (remaining.size) throw failed();

  // JMAP reports any clamped limit and fills the page until that limit or the end of the results.
  let incomplete = query.ids.length === limit || get.notFound.length > 0;
  const matches = query.ids.flatMap((id) => {
    const row = get.list.find((entry) => entry.id === id);
    if (!row) return [];
    const subject =
      row.subject === null ? null : [...row.subject].slice(0, maxSubjectCharacters).join("");
    incomplete ||= subject !== row.subject;
    return [{ subject, receivedAt: row.receivedAt }];
  });
  return { kind: "untrusted", source: "fastmail", data: { matches, incomplete } } as const;
}

/** An injected read dependency for one explicitly selected Fastmail account and mailbox. */
export function fastmailRead(config: Selection, dependencies: Dependencies) {
  const selection = selectionSchema.parse(config);
  const { accountId, mailboxId, apiUrl } = selection;
  return {
    bind(isAuthorized: () => boolean): OperatorToolBinding {
      let started = false;
      return {
        tools: [
          {
            name: fastmailReadToolName,
            description:
              "Search subjects in the selected Fastmail mailbox and return up to five subjects and received times.",
            inputSchema,
            validateRawArguments: true,
          },
        ],
        async invoke(name, args, { signal }) {
          const current = () => !signal?.aborted && isAuthorized() === true;
          if (!current()) return stale;
          const input = inputSchema.safeParse(args);
          if (name !== fastmailReadToolName || !input.success)
            return { kind: "denied", reason: "Invalid Fastmail read request" };
          if (started) return { kind: "denied", reason: "Fastmail search already attempted" };
          started = true;

          const lifetime = new AbortController();
          const signals = [lifetime.signal, AbortSignal.timeout(deadlineMs)];
          if (signal) signals.push(signal);
          const requestSignal = AbortSignal.any(signals);
          const cancelled = Promise.withResolvers<never>();
          const onAbort = () => cancelled.reject(failed());
          const requireCurrent = () => {
            if (requestSignal.aborted || !current()) throw failed();
          };
          let remaining = maxReplyBytes;

          async function request(url: string, token: string, body?: string): Promise<unknown> {
            requireCurrent();
            const response = await dependencies.fetch(url, {
              method: body === undefined ? "GET" : "POST",
              headers: {
                authorization: `Bearer ${token}`,
                accept: "application/json",
                ...(body !== undefined && { "content-type": "application/json" }),
              },
              body,
              signal: requestSignal,
              redirect: "error",
              proxy: false,
              cache: "no-store",
            });
            if (
              requestSignal.aborted ||
              !current() ||
              !response.ok ||
              response.redirected ||
              (response.url !== "" && response.url !== url) ||
              response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
                "application/json" ||
              !response.body
            ) {
              void response.body?.cancel().catch(() => undefined);
              throw failed();
            }
            const reader = response.body.getReader();
            const stopReading = () => void reader.cancel().catch(() => undefined);
            const decoder = new TextDecoder("utf-8", { fatal: true });
            requestSignal.addEventListener("abort", stopReading, { once: true });
            try {
              let text = "";
              for (;;) {
                const { done, value } = await reader.read();
                requireCurrent();
                if (done) return JSON.parse(text + decoder.decode());
                remaining -= value.byteLength;
                if (remaining < 0) throw failed();
                text += decoder.decode(value, { stream: true });
              }
            } finally {
              requestSignal.removeEventListener("abort", stopReading);
              stopReading();
              reader.releaseLock();
            }
          }

          async function search(subject: string) {
            requireCurrent();
            const token = await dependencies.accessToken(requestSignal);
            if (!token || token.length > 2048 || !/^[A-Za-z0-9._~+/-]+=*$/u.test(token))
              throw failed();
            const session = sessionSchema.parse(await request(sessionUrl, token));
            const account = Object.hasOwn(session.accounts, accountId)
              ? session.accounts[accountId]
              : undefined;
            if (
              session.apiUrl !== apiUrl ||
              session.primaryAccounts[mail] !== accountId ||
              !account?.isPersonal ||
              !account.accountCapabilities[mail]
            )
              throw failed();

            const response = await request(
              apiUrl,
              token,
              JSON.stringify({
                using: [core, mail],
                methodCalls: [
                  [
                    "Email/query",
                    {
                      accountId,
                      filter: { inMailbox: mailboxId, subject },
                      sort: [{ property: "receivedAt", isAscending: false }],
                      limit: maxMatches,
                    },
                    "search",
                  ],
                  [
                    "Email/get",
                    {
                      accountId,
                      "#ids": { resultOf: "search", name: "Email/query", path: "/ids" },
                      properties: ["id", "mailboxIds", "subject", "receivedAt"],
                    },
                    "metadata",
                  ],
                ],
              }),
            );
            return project(response, selection);
          }

          requestSignal.addEventListener("abort", onAbort, { once: true });
          try {
            const result = await Promise.race([cancelled.promise, search(input.data.subject)]);
            return current() ? (requestSignal.aborted ? unavailable : result) : stale;
          } catch {
            return current() ? unavailable : stale;
          } finally {
            requestSignal.removeEventListener("abort", onAbort);
            lifetime.abort();
          }
        },
      };
    },
  };
}

export type FastmailReadBinding = Pick<ReturnType<typeof fastmailRead>, "bind">;
