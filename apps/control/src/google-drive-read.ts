import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { daemonToolScopeKey, type DaemonToolScope } from "./daemon-tool-approvals.ts";

export const googleDriveReadToolName = "drive_doc_modified_time";
const inputSchema = z.strictObject({});
const id = z.string().regex(/^[A-Za-z0-9_-]{1,255}$/u);
const selectionSchema = z.strictObject({ accountId: id, fileId: id, revision: z.int().positive() });
const metadataSchema = z.object({
  id,
  mimeType: z.literal("application/vnd.google-apps.document"),
  // An omitted field cannot establish that the selected document is still out of the trash.
  trashed: z.literal(false),
  modifiedTime: z.iso
    .datetime({ offset: true })
    .max(35)
    .regex(/T\d\d:\d\d:\d\d/u),
  error: z.never().optional(),
});
const stale = { kind: "denied", reason: "Drive read is no longer authorized" } as const;
const unavailable = { kind: "unavailable", reason: "The Drive read was unavailable" } as const;
const maxReplyBytes = 8 * 1024;
const deadlineMs = 5_000;

type Dependencies = {
  /** The owner changes the revision on every selection, including reselection of the same file. */
  selection(): z.infer<typeof selectionSchema> | undefined;
  accessToken(
    accountId: string,
    signal: AbortSignal,
  ): Promise<{ accountId: string; token: string } | undefined>;
  fetch(url: string, init: RequestInit & { proxy: false }): Promise<Response>;
};

async function readMetadata(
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
    return metadataSchema.parse(JSON.parse(text));
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
    reader.releaseLock();
  }
}

/** A single owner selection for one dispatch. Rebinding cannot replenish the attempt. */
export function googleDriveRead(scope: DaemonToolScope, dependencies: Dependencies) {
  const key = daemonToolScopeKey(scope);
  const selection = selectionSchema.safeParse(dependencies.selection());
  if (!selection.success) throw new Error("Invalid Drive selection");
  const { accountId, fileId, revision } = selection.data;
  const fields = "id,mimeType,trashed,modifiedTime";
  const url = `https://www.googleapis.com/drive/v3/files/${fileId}?${new URLSearchParams({ fields })}`;
  let started = false;
  function selected() {
    try {
      const live = dependencies.selection();
      return live?.accountId === accountId && live.fileId === fileId && live.revision === revision;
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
            name: googleDriveReadToolName,
            description:
              "When anyone last modified the Google Doc selected by the owner for this task.",
            inputSchema,
            validateRawArguments: true,
          },
        ],
        async invoke(name, args, { signal }) {
          const current = () => !signal?.aborted && isAuthorized() === true && selected();
          if (!current()) return stale;
          if (name !== googleDriveReadToolName || !inputSchema.safeParse(args).success)
            return { kind: "denied", reason: "Invalid Drive read request" };
          if (started) return { kind: "denied", reason: "Drive read already attempted" };
          started = true;

          const lifetime = new AbortController();
          const signals = [lifetime.signal, AbortSignal.timeout(deadlineMs)];
          if (signal) signals.push(signal);
          const requestSignal = AbortSignal.any(signals);
          const cancelled = Promise.withResolvers<typeof unavailable>();
          const onAbort = () => cancelled.resolve(unavailable);
          async function lookup() {
            const credential = await dependencies.accessToken(accountId, requestSignal);
            if (
              requestSignal.aborted ||
              !current() ||
              credential?.accountId !== accountId ||
              typeof credential.token !== "string" ||
              credential.token.length > 2048 ||
              !/^[A-Za-z0-9._~+/-]+=*$/u.test(credential.token)
            )
              return unavailable;
            const response = await dependencies.fetch(url, {
              method: "GET",
              headers: { authorization: `Bearer ${credential.token}`, accept: "application/json" },
              signal: requestSignal,
              redirect: "error",
              proxy: false,
              credentials: "omit",
              cache: "no-store",
            });
            const doc = await readMetadata(response, url, requestSignal, current);
            if (doc.id !== fileId) return unavailable;
            return {
              kind: "untrusted",
              source: "google-drive",
              data: { modifiedTime: doc.modifiedTime },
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

export type GoogleDriveReadBinding = ReturnType<typeof googleDriveRead>;
