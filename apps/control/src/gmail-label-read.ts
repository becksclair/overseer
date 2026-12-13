import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { daemonToolScopeKey, type DaemonToolScope } from "./daemon-tool-approvals.ts";

export const gmailLabelReadToolName = "gmail_label_count";
const inputSchema = z.strictObject({});
const labelId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const selectionSchema = z.strictObject({ labelId, revision: z.int().positive() });
const count = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const labelSchema = z.object({
  id: labelId,
  // Only a label the owner made; system mailboxes such as INBOX or SENT stay out of scope.
  type: z.literal("user"),
  messagesTotal: count,
  messagesUnread: count,
  error: z.never().optional(),
});
const stale = { kind: "denied", reason: "Gmail read is no longer authorized" } as const;
const unavailable = { kind: "unavailable", reason: "The Gmail read was unavailable" } as const;
const maxReplyBytes = 4 * 1024;
const deadlineMs = 5_000;

type Dependencies = {
  /** The owner changes the revision on every selection, including reselection of the same label. */
  selection(): z.infer<typeof selectionSchema> | undefined;
  /** A token from the Gmail-only grant, limited to the gmail.metadata scope. */
  accessToken(signal: AbortSignal): Promise<string | undefined>;
  fetch(url: string, init: RequestInit & { proxy: false }): Promise<Response>;
};

async function readLabel(
  response: Response,
  url: string,
  signal: AbortSignal,
  current: () => boolean,
) {
  if (
    signal.aborted ||
    !current() ||
    response.status !== 200 ||
    response.redirected ||
    (response.url !== "" && response.url !== url) ||
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
      "application/json" ||
    !response.body
  ) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(unavailable.reason);
  }
  const reader = response.body.getReader();
  const stop = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const bytes = new Uint8Array(maxReplyBytes);
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted || !current()) throw new Error(unavailable.reason);
      if (done) break;
      if (value.byteLength > maxReplyBytes - length) throw new Error(unavailable.reason);
      bytes.set(value, length);
      length += value.byteLength;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    return labelSchema.parse(JSON.parse(text));
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
    reader.releaseLock();
  }
}

/**
 * Message counts for the one Gmail label the owner selected for one dispatch. The model supplies no
 * arguments, and the reply carries no label name, message, header or thread data.
 * Rebinding cannot replenish the attempt.
 */
export function gmailLabelRead(scope: DaemonToolScope, dependencies: Dependencies) {
  const key = daemonToolScopeKey(scope);
  const selection = selectionSchema.safeParse(dependencies.selection());
  if (!selection.success) throw new Error("Invalid Gmail selection");
  const { labelId: id, revision } = selection.data;
  const fields = "id,type,messagesTotal,messagesUnread";
  const url = `https://gmail.googleapis.com/gmail/v1/users/me/labels/${id}?${new URLSearchParams({ fields })}`;
  let started = false;
  function selected() {
    try {
      const live = dependencies.selection();
      return live?.labelId === id && live.revision === revision;
    } catch {
      return false;
    }
  }
  return {
    bind(expected: DaemonToolScope, isAuthorized: () => boolean): OperatorToolBinding | undefined {
      if (started || daemonToolScopeKey(expected) !== key || !selected()) return;
      return {
        tools: [
          {
            name: gmailLabelReadToolName,
            description:
              "How many messages, and how many unread, carry the Gmail label the owner selected for this task.",
            inputSchema,
            validateRawArguments: true,
          },
        ],
        async invoke(name, args, { signal }) {
          const current = () => !signal?.aborted && isAuthorized() === true && selected();
          if (!current()) return stale;
          if (name !== gmailLabelReadToolName || !inputSchema.safeParse(args).success)
            return { kind: "denied", reason: "Invalid Gmail read request" };
          if (started) return { kind: "denied", reason: "Gmail read already attempted" };
          started = true;

          const lifetime = new AbortController();
          const signals = [lifetime.signal, AbortSignal.timeout(deadlineMs)];
          if (signal) signals.push(signal);
          const requestSignal = AbortSignal.any(signals);
          const cancelled = Promise.withResolvers<typeof unavailable>();
          const onAbort = () => cancelled.resolve(unavailable);
          async function lookup() {
            const token = await dependencies.accessToken(requestSignal);
            if (
              requestSignal.aborted ||
              !current() ||
              typeof token !== "string" ||
              token.length > 2048 ||
              !/^[A-Za-z0-9._~+/-]+=*$/u.test(token)
            )
              return unavailable;
            const response = await dependencies.fetch(url, {
              method: "GET",
              headers: { authorization: `Bearer ${token}`, accept: "application/json" },
              signal: requestSignal,
              redirect: "error",
              proxy: false,
              credentials: "omit",
              cache: "no-store",
            });
            const label = await readLabel(response, url, requestSignal, current);
            if (label.id !== id) return unavailable;
            return {
              kind: "untrusted",
              source: "gmail",
              data: { messagesTotal: label.messagesTotal, messagesUnread: label.messagesUnread },
            } as const;
          }
          requestSignal.addEventListener("abort", onAbort, { once: true });
          try {
            const result = await Promise.race([cancelled.promise, lookup()]);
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

/**
 * Build one `gmailLabelRead` per dispatch and reuse it across binds: a fresh instance would give
 * the dispatch another attempt.
 */
export type GmailLabelReadBinding = Pick<ReturnType<typeof gmailLabelRead>, "bind">;
