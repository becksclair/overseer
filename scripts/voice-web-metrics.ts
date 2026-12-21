type Delta = { type: string; startMs?: number; transcript?: string };
type Usage = { totalCostUsd: number; costBasis: { estimated: number; missing: number } };
type Evidence = {
  role?: string;
  startMs?: number;
  name?: string;
  endMs?: number;
  args?: { query?: string; url?: string; offset?: number };
  result?: { reason?: string; source?: string };
};

export function webMetrics(
  report: {
    voiceEvents?: Delta[];
    isolatedUsage?: { calls: Usage[] };
  },
  events: Evidence[],
  request: Evidence | undefined,
  useful: RegExp | undefined,
) {
  // A single Live turn can contain both the acknowledgement and the answer.
  // Match across provider token boundaries and use the audio clock for both ends.
  const end = request?.endMs;
  let timeToUsefulAnswerMs: number | null = null;
  const starts = new Set(events.filter((e) => e.role === "assistant").map((e) => e.startMs));
  const tokens = (report.voiceEvents ?? []).filter(
    (e) => e.type === "session.output_transcript.delta",
  );
  const parts = tokens.map(
    (token) =>
      (starts.has(token.startMs) ? " " : "") +
      (token.transcript ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase(),
  );
  const speech = parts.join("");
  if (end !== undefined && useful) {
    const first = tokens.findIndex((e) => e.startMs !== undefined && e.startMs >= end);
    const match = first < 0 ? null : useful.exec(parts.slice(first).join(""));
    if (match) {
      let offset = 0;
      for (let i = first; i < tokens.length; i++) {
        offset += parts[i]!.length;
        if (offset > match.index) {
          const at = tokens[i]?.startMs;
          if (at !== undefined) timeToUsefulAnswerMs = at - end;
          break;
        }
      }
    }
  }
  const phrases =
    speech.match(/\b(?:let['’]s see+|where are you|a ve+r|one moment|un segundo)\b/gu) ?? [];
  const repeatedFiller =
    phrases.length - new Set(phrases.map((s) => s.replace("’", "'").replace(/e{2,}/gu, "e"))).size;
  const seen = new Set<string>();
  let repeatLookups = 0,
    searches = 0,
    fetches = 0,
    failed = 0,
    skippedParallel = 0;
  for (const e of events) {
    if (e.name !== "public_web_search" && e.name !== "public_web_fetch") continue;
    if (e.result?.reason?.startsWith("Skipped parallel search")) {
      skippedParallel++;
      continue;
    }
    if (e.name === "public_web_search") searches++;
    else fetches++;
    if (e.result?.source !== "public_web") {
      failed++;
      continue;
    }
    const key =
      e.args?.query?.toLowerCase().trim() ??
      (e.args?.url && e.args.url.split("#")[0] + ":" + (e.args.offset ?? 0));
    if (!key) continue;
    if (seen.has(key)) repeatLookups++;
    seen.add(key);
  }
  const calls = report.isolatedUsage?.calls ?? [];
  return {
    timeToUsefulAnswerMs,
    searches,
    fetches,
    skippedParallel,
    failed,
    repeatLookups,
    repeatedFiller,
    appCostUsd: calls.length ? calls.reduce((sum, c) => sum + c.totalCostUsd, 0) : null,
    costBasis:
      !calls.length || calls.some((c) => c.costBasis.missing)
        ? "incomplete"
        : calls.some((c) => c.costBasis.estimated)
          ? "estimated"
          : "reported",
  };
}
