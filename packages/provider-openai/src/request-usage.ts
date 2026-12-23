export type UsageOwner = { voiceSessionId: string } & (
  | { providerSessionId: string }
  | { logicalCallId: string }
);

export type AuxiliaryUsage = {
  provider: string;
  model: string;
  serviceTier?: string;
  createdAt: string;
  requestId: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reportedCostUsd?: number;
  webSearchCalls?: number;
};
export type UsageObserver = (usage: AuxiliaryUsage, owner?: UsageOwner) => void;

function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export async function readMeteredResponse(
  response: Response,
  model: string,
  createdAt: string,
  onUsage?: UsageObserver,
  owner?: UsageOwner,
) {
  let payload;
  try {
    payload = await response.json();
    return payload;
  } finally {
    if (onUsage) {
      const usage = payload?.usage;
      const details = usage?.input_tokens_details;
      const total = count(usage?.input_tokens);
      const read = count(details?.cached_tokens ?? 0);
      const write = count(details?.cache_write_tokens ?? 0);
      // Decisions bills only input, including cache reads and writes in input_tokens.
      const output = model.endsWith(":decisions") ? 0 : count(usage?.output_tokens);
      const valid =
        total !== undefined &&
        read !== undefined &&
        write !== undefined &&
        read + write <= total &&
        output !== undefined;
      const webSearchCalls =
        count(payload?.tool_usage?.web_search?.num_requests) ??
        (Array.isArray(payload?.output)
          ? payload.output.filter(
              (item: { type?: string; status?: string; action?: { type?: string } } | null) =>
                item?.type === "web_search_call" &&
                item.status === "completed" &&
                item.action?.type === "search",
            ).length
          : 0);
      const fee = usage?.cost_usd ?? payload?.cost_usd;
      const id = payload?.id ?? response.headers.get("x-request-id");
      try {
        onUsage(
          {
            provider: "openai",
            model,
            createdAt,
            requestId:
              typeof id === "string" && /^[a-zA-Z0-9._:-]+$/.test(id) ? id : crypto.randomUUID(),
            inputTokens: valid ? total - read - write : 0,
            cachedInputTokens: valid ? read : 0,
            cacheWriteTokens: valid ? write : 0,
            outputTokens: valid ? output : 0,
            ...(webSearchCalls && { webSearchCalls }),
            reportedCostUsd: typeof fee === "number" ? fee : undefined,
          },
          owner,
        );
      } catch {}
    }
  }
}
