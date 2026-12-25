import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { SourceLabel } from "@overseer/protocol";
import { z } from "zod";
import { claimLine } from "./claim-line.ts";
import { HindsightMcpClient, HindsightMemoryError } from "./hindsight-memory-mcp.ts";

export const memoryRecallInput = z.strictObject({
  query: z.string().trim().min(1).max(4_000),
});
export const MAX_MEMORY_CONTENT = 16_000;
const captureInput = z.strictObject({ content: z.string().refine((value) => !!value.trim()) });
export const memoryRetainInput = z.strictObject({
  content: z
    .string()
    .max(MAX_MEMORY_CONTENT)
    .refine((value) => !!value.trim()),
});
export const memoryRetainRequestId = z.string().trim().min(1).max(512);

const recallResult = z.object({
  error: z.never().optional(),
  results: z.array(
    z.object({
      text: z.string(),
      context_ref: z.string().nullish(),
      context: z.string().nullish(),
    }),
  ),
  contexts: z.record(z.string(), z.string()).optional(),
});
const retainResult = z.object({
  status: z.literal("completed"),
  memory_ids: z.array(z.string()),
});

function validBankSegment(segment: string) {
  try {
    const bank = decodeURIComponent(segment);
    return Buffer.byteLength(bank, "utf8") <= 192 && !/[/\p{Cc}]/u.test(bank);
  } catch {
    return false;
  }
}

function configuration(env: NodeJS.ProcessEnv) {
  const rawUrl = env.OVERSEER_HINDSIGHT_MCP_URL;
  const endpoint = rawUrl ? URL.parse(rawUrl) : null;
  const bank = endpoint && /^\/mcp\/([^/]+)\/?$/.exec(endpoint.pathname)?.[1];
  if (
    !endpoint ||
    !bank ||
    !validBankSegment(bank) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new HindsightMemoryError(
      "configuration",
      "Set OVERSEER_HINDSIGHT_MCP_URL to one bank-scoped /mcp/<bank> URL.",
    );

  const { hostname, protocol } = endpoint;
  const loopback =
    hostname === "localhost" ||
    hostname === "[::1]" ||
    (isIP(hostname) === 4 && hostname.startsWith("127."));
  const decoded = decodeURIComponent(bank);
  if (
    !loopback ||
    /^(kate|kate-dev)$/i.test(decoded) ||
    !["http:", "https:"].includes(protocol) ||
    decoded !== env.OVERSEER_HINDSIGHT_FIXTURE_BANK
  )
    throw new HindsightMemoryError(
      "configuration",
      "Stock Hindsight requires a loopback URL and a matching OVERSEER_HINDSIGHT_FIXTURE_BANK.",
    );

  const token = env.OVERSEER_HINDSIGHT_TOKEN?.trim();
  if (token && !/^[!-~]+$/.test(token))
    throw new HindsightMemoryError(
      "configuration",
      "OVERSEER_HINDSIGHT_TOKEN is not a valid bearer token.",
    );

  endpoint.pathname = `/mcp/${bank}/`;
  return { endpoint, token };
}

function unconfirmed(documentId: string) {
  return new HindsightMemoryError(
    "retain-unconfirmed",
    `Hindsight did not confirm retention for ${documentId}. The write may have succeeded.`,
  );
}

export function hindsightDocumentId(requestId: string) {
  const hash = createHash("sha256").update(requestId).digest("hex");
  return `overseer-memory-${hash}`;
}

export class HindsightMemory {
  readonly documentId = hindsightDocumentId;
  readonly #client: HindsightMcpClient;
  readonly destination: string;

  constructor(env: NodeJS.ProcessEnv) {
    const { endpoint, token } = configuration(env);
    this.destination = createHash("sha256")
      .update(JSON.stringify([endpoint.origin, decodeURIComponent(endpoint.pathname)]))
      .digest("hex");
    this.#client = new HindsightMcpClient(endpoint, token);
  }

  async recall(input: unknown, canDispatch?: () => boolean) {
    const request = memoryRecallInput.safeParse(input).data;
    if (!request) throw new HindsightMemoryError("input", "Provide a nonempty memory query.");
    const reply = await this.#client.call(
      "recall",
      { query: request.query, budget: "low", max_tokens: 1024 },
      canDispatch,
    );
    const result = recallResult.safeParse(reply).data;
    if (!result)
      throw new HindsightMemoryError("unavailable", "Hindsight did not return recall results.");

    return {
      source: "hindsight" as const,
      trust: "untrusted" as const,
      results: result.results.map(({ text, context_ref, context }) => {
        const contexts = result.contexts;
        const qualification =
          contexts && context_ref && Object.hasOwn(contexts, context_ref)
            ? contexts[context_ref]
            : context;
        return qualification ? { text, context: qualification } : { text };
      }),
    };
  }

  /** requestId is supplied by the trusted caller for one immutable retain request. */
  async retain(
    requestId: string,
    input: unknown,
    options: {
      captureRole?: "user" | "assistant";
      sources?: readonly SourceLabel[];
      canDispatch?: () => boolean;
    } = {},
  ) {
    const id = memoryRetainRequestId.safeParse(requestId).data;
    const request = (options.captureRole ? captureInput : memoryRetainInput).safeParse(input).data;
    if (!id || !request)
      throw new HindsightMemoryError("input", "Provide a retain request ID and nonempty content.");
    const documentId = hindsightDocumentId(id);
    const reply = await this.#client
      .call(
        "sync_retain",
        {
          content: request.content,
          context: options.captureRole
            ? [
                `Overseer conversation capture (${options.captureRole})`,
                claimLine("", options.sources ?? []).trim(),
              ]
                .filter(Boolean)
                .join(". ")
            : "Overseer explicit memory",
          document_id: documentId,
        },
        options.canDispatch,
      )
      .catch((error: unknown) => {
        if (error instanceof HindsightMemoryError && error.code === "retain-unconfirmed")
          throw unconfirmed(documentId);
        throw error;
      });
    const receipt = retainResult.safeParse(reply).data;
    if (!receipt) throw unconfirmed(documentId);
    return { status: receipt.status, documentId, memoryIds: receipt.memory_ids };
  }

  close() {
    return this.#client.close();
  }
}
