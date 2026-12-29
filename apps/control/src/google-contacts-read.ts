import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";

export const googleContactsReadToolName = "contacts_find_name";
const api = "https://people.googleapis.com/v1/";
const maxMembers = 50;
const maxMatches = 5;
const maxDisplayNameCharacters = 80;
const maxReplyBytes = 256 * 1024;
const deadlineMs = 5_000;
const systemGroups = new Set([
  "all",
  "blocked",
  "chatBuddies",
  "coworkers",
  "family",
  "friends",
  "myContacts",
  "starred",
]);
const loneSurrogate = /\p{Surrogate}/u;
const control = /\p{Cc}/u;

const groupSchema = z
  .string()
  .regex(/^contactGroups\/[A-Za-z0-9_-]{1,128}$/u)
  .refine((name) => !systemGroups.has(name.slice("contactGroups/".length)));
const prefixSchema = z
  .string()
  .refine(
    (value) =>
      value.trim() !== "" &&
      Buffer.byteLength(value) <= 64 &&
      !loneSurrogate.test(value) &&
      !control.test(value),
  );
/** On a call the owner speaks the prefix instead of selecting it in a form. */
export function spokenContactLookup(
  select: (prefix: string) => OperatorToolBinding | undefined,
): OperatorToolBinding {
  const spoken = z.strictObject({ prefix: prefixSchema });
  return {
    tools: [
      {
        name: googleContactsReadToolName,
        description:
          "Look up the name prefix the owner gave on this call in the selected contact group.",
        inputSchema: spoken,
        validateRawArguments: true,
      },
    ],
    async invoke(name, args, call) {
      const input = spoken.safeParse(args);
      const lookup =
        input.success && name === googleContactsReadToolName
          ? select(input.data.prefix)
          : undefined;
      return lookup
        ? lookup.invoke(name, {}, call)
        : { kind: "denied", reason: "Contact lookup is unavailable." };
    },
  };
}

const inputSchema = z.strictObject({});
const personName = z.string().regex(/^people\/[A-Za-z0-9_-]{1,128}$/u);
const text = z
  .string()
  .refine((value) => !loneSurrogate.test(value))
  .optional();

const groupReplySchema = z.object({
  resourceName: z.string(),
  groupType: z.string(),
  memberCount: z.int().min(0).optional(),
  memberResourceNames: z.array(personName).max(maxMembers).optional(),
});
const nameSchema = z.object({
  metadata: z.object({ source: z.object({ type: z.string() }) }).optional(),
  displayName: text,
  givenName: text,
  familyName: text,
});
const batchReplySchema = z.object({
  responses: z
    .array(
      z.object({
        requestedResourceName: personName,
        status: z.object({ code: z.int().optional() }).optional(),
        person: z.object({ names: z.array(nameSchema).optional() }).optional(),
      }),
    )
    .max(maxMembers),
});

type Selection = { groupResourceName: string };
type Dependencies = {
  accessToken: (signal: AbortSignal) => Promise<string | undefined>;
  fetch: (url: string, init: RequestInit & { proxy: false }) => Promise<Response>;
};

const stale = { kind: "denied", reason: "Contacts read is no longer authorized" } as const;
const unavailable = { kind: "unavailable", reason: "The Contacts read was unavailable" } as const;
const failed = () => new Error(unavailable.reason);
const NOT_FOUND = 5;

/** Members of the selected group whose contact-sourced name starts with the exact prefix. */
function project(
  members: readonly string[],
  reply: z.infer<typeof batchReplySchema>,
  prefix: string,
  memberCount: number,
) {
  const remaining = new Set(members);
  let incomplete = memberCount > members.length;
  const matches: Array<{ displayName: string }> = [];
  for (const { requestedResourceName, status, person } of reply.responses) {
    if (!remaining.delete(requestedResourceName)) throw failed();
    const code = status?.code ?? 0;
    if (code === NOT_FOUND) {
      incomplete = true;
      continue;
    }
    if (code !== 0 || !person) throw failed();

    // A person merges contact and profile data. Only the owner's own contact entry counts.
    const name = person.names?.find(({ metadata }) => metadata?.source.type === "CONTACT");
    const fields = [name?.displayName, name?.givenName, name?.familyName];
    if (!fields.some((field) => field?.normalize("NFC").startsWith(prefix))) continue;
    // A matching contact with nothing displayable is reported as missing coverage, not hidden.
    if (!name?.displayName || matches.length === maxMatches) {
      incomplete = true;
      continue;
    }
    const displayName = [...name.displayName].slice(0, maxDisplayNameCharacters).join("");
    incomplete ||= displayName !== name.displayName;
    matches.push({ displayName });
  }
  if (remaining.size) throw failed();
  return { kind: "untrusted", source: "google-contacts", data: { matches, incomplete } } as const;
}

/**
 * An injected read dependency for one explicitly selected contact group. The trusted caller binds
 * the exact name prefix; the model supplies no arguments, so it cannot choose what is looked up.
 */
export function googleContactsRead(config: Selection, dependencies: Dependencies) {
  const group = groupSchema.parse(config.groupResourceName);
  return {
    bind(selectedPrefix: string, isAuthorized: () => boolean): OperatorToolBinding {
      const prefix = prefixSchema.parse(selectedPrefix).normalize("NFC");
      return {
        tools: [
          {
            name: googleContactsReadToolName,
            description:
              "Look up the name the owner selected in the selected contact group and return up to five matching display names.",
            inputSchema,
            validateRawArguments: true,
          },
        ],
        async invoke(name, args, { signal }) {
          const current = () => !signal?.aborted && isAuthorized() === true;
          if (!current()) return stale;
          if (name !== googleContactsReadToolName || !inputSchema.safeParse(args).success)
            return { kind: "denied", reason: "Invalid Contacts read request" };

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

          async function request(url: string, token: string): Promise<unknown> {
            requireCurrent();
            const response = await dependencies.fetch(url, {
              method: "GET",
              headers: { authorization: `Bearer ${token}`, accept: "application/json" },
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
              let body = "";
              for (;;) {
                const { done, value } = await reader.read();
                requireCurrent();
                if (done) return JSON.parse(body + decoder.decode());
                remaining -= value.byteLength;
                if (remaining < 0) throw failed();
                body += decoder.decode(value, { stream: true });
              }
            } finally {
              requestSignal.removeEventListener("abort", stopReading);
              stopReading();
              reader.releaseLock();
            }
          }

          async function lookUp() {
            requireCurrent();
            const token = await dependencies.accessToken(requestSignal);
            if (!token || token.length > 2048 || !/^[A-Za-z0-9._~+/-]+=*$/u.test(token))
              throw failed();

            const groupUrl = `${api}${group}?${new URLSearchParams({
              maxMembers: String(maxMembers),
              groupFields: "groupType,memberCount",
            })}`;
            const selected = groupReplySchema.parse(await request(groupUrl, token));
            const members = selected.memberResourceNames ?? [];
            if (
              selected.resourceName !== group ||
              selected.groupType !== "USER_CONTACT_GROUP" ||
              new Set(members).size !== members.length
            )
              throw failed();
            // The API omits a zero count, so members without a count cannot be shown to be complete.
            const memberCount = selected.memberCount ?? 0;
            if (memberCount < members.length) throw failed();
            if (!members.length) return project(members, { responses: [] }, prefix, memberCount);

            const query = new URLSearchParams({
              personFields: "names",
              sources: "READ_SOURCE_TYPE_CONTACT",
            });
            for (const member of members) query.append("resourceNames", member);
            const batchUrl = `${api}people:batchGet?${query}`;
            const reply = batchReplySchema.parse(await request(batchUrl, token));
            return project(members, reply, prefix, memberCount);
          }

          requestSignal.addEventListener("abort", onAbort, { once: true });
          try {
            const result = await Promise.race([cancelled.promise, lookUp()]);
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
