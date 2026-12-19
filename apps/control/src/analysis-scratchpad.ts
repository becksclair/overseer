import { environmentSecrets, sanitize } from "./diagnostic-sanitize.ts";

export type AnalysisFindingCertainty = "confirmed" | "uncertain";
export type AnalysisPinView = {
  findingId: string;
  turnId?: string | null;
  label: string;
  summary: string;
  certainty: AnalysisFindingCertainty;
  pinnedAtMs: number;
};

type PinInput = Pick<AnalysisPinView, "label" | "summary" | "turnId"> & {
  certainty?: AnalysisFindingCertainty;
  discardRest?: boolean;
};
type DiscardInput = { findingId?: string; discardAll?: boolean; discardUnpinned?: boolean };
type ActiveAnalysisExchange = {
  question: string;
  answer: string;
};

type Epoch = {
  epoch: number;
  sequence: number;
  pins: AnalysisPinView[];
  pinsOnly: boolean;
  exchanges: ActiveAnalysisExchange[];
};

const MAX_PINS = 12;
const MAX_LABEL = 80;
const MAX_SUMMARY = 360;
const MAX_RETAINED_EXCHANGES = 3;
const MAX_EXIT_TAKEAWAY_CHARS = 1_100;
const MAX_TAKEAWAY_QUESTION_CHARS = 120;
const MAX_TAKEAWAY_ANSWER_CHARS = 360;

function compactTakeawayField(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/gu, " ").replace(/<{3,}/gu, "<").replace(/>{3,}/gu, ">").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function formatExitTakeaway(
  exchanges: readonly ActiveAnalysisExchange[],
  budget = MAX_EXIT_TAKEAWAY_CHARS,
): string | undefined {
  const formatted = exchanges.map(
    (item) =>
      `Q: ${compactTakeawayField(item.question, MAX_TAKEAWAY_QUESTION_CHARS)} | A: ${compactTakeawayField(item.answer, MAX_TAKEAWAY_ANSWER_CHARS)}`,
  );
  const kept: string[] = [];
  let total = 0;
  for (let index = formatted.length - 1; index >= 0; index -= 1) {
    const line = formatted[index]!;
    const sep = kept.length > 0 ? 1 : 0;
    if (total + sep + line.length > budget) break;
    kept.unshift(line);
    total += sep + line.length;
  }
  return kept.join("\n") || undefined;
}

function formatPins(pins: AnalysisPinView[]) {
  const lines = pins.map(
    ({ certainty, turnId, label, summary }) =>
      `[${certainty}${turnId ? " " + turnId : ""}] ${label}: ${summary}`,
  );
  const full = lines.join("\n");
  if (full.length <= MAX_EXIT_TAKEAWAY_CHARS) return full;

  // Reserve space for every pin, redistributing unused space from the shortest first.
  let remaining = MAX_EXIT_TAKEAWAY_CHARS - (lines.length - 1);
  const shortestFirst = lines
    .map((_, i) => i)
    .toSorted((a, b) => lines[a]!.length - lines[b]!.length);
  for (const [rank, index] of shortestFirst.entries()) {
    const budget = Math.floor(remaining / (lines.length - rank));
    if (lines[index]!.length > budget) {
      const { certainty, turnId, label, summary } = pins[index]!;
      const link = turnId && turnId.length + 32 < budget ? " " + turnId : "";
      const prefix = `[${certainty}${link}] `;
      const title = compactTakeawayField(label, Math.floor((budget - prefix.length) / 3));
      const body = compactTakeawayField(summary, budget - prefix.length - title.length - 2);
      lines[index] = `${prefix}${title}: ${body}`;
    }
    remaining -= lines[index]!.length;
  }
  return lines.join("\n");
}

/** No persistence or telemetry. A session exists only between resetEpoch and clearSession. */
export class AnalysisScratchpad {
  readonly #sessions = new Map<string, Epoch>();
  readonly #secrets = new Set(environmentSecrets(process.env));
  #closed = false;

  constructor(private readonly onPinsChanged?: (sessionId: string) => void) {}

  #notify(sessionId: string) {
    // A disconnected companion must not interrupt a discard, reset, or shutdown.
    try {
      this.onPinsChanged?.(sessionId);
    } catch {
      // Views can always refresh from listPins.
    }
  }

  resetEpoch(sessionId: string, epoch: number) {
    if (this.#closed) return;
    const hadPins = this.#sessions.get(sessionId)?.pins.length;
    this.#sessions.set(sessionId, { epoch, sequence: 0, pins: [], pinsOnly: false, exchanges: [] });
    if (hadPins) this.#notify(sessionId);
  }

  clearSession(sessionId: string) {
    const hadPins = this.#sessions.get(sessionId)?.pins.length;
    this.#sessions.delete(sessionId);
    if (hadPins) this.#notify(sessionId);
  }

  close() {
    this.#closed = true;
    for (const id of this.#sessions.keys()) this.clearSession(id);
    this.#secrets.clear();
  }

  protect(text: string) {
    if (this.#closed || text.trim().length < 4 || this.#secrets.has(text)) return;
    this.#secrets.add(text);
    for (const [id, state] of this.#sessions) {
      state.exchanges = state.exchanges.map((item) => this.#exchange(item));
      state.pins = this.listPins(id);
      if (state.pins.length) this.#notify(id);
    }
  }

  #fields({ label, summary, turnId }: PinInput, extra: string[] = []) {
    const safe = sanitize(
      { label, summary, turnId },
      extra.length ? [...this.#secrets, ...extra] : this.#secrets,
    );
    return {
      label: compactTakeawayField(String(safe.label), MAX_LABEL),
      summary: compactTakeawayField(String(safe.summary), MAX_SUMMARY),
      ...(typeof safe.turnId === "string" && { turnId: safe.turnId }),
    };
  }

  listPins(sessionId: string): AnalysisPinView[] {
    return (this.#sessions.get(sessionId)?.pins ?? []).map((pin) =>
      Object.assign(this.#fields(pin), {
        findingId: pin.findingId,
        certainty: pin.certainty,
        pinnedAtMs: pin.pinnedAtMs,
      }),
    );
  }

  pin(sessionId: string, input: PinInput, secrets: string[] = []) {
    const state = this.#sessions.get(sessionId);
    if (!state) return { ok: false as const, reason: "No active analysis epoch." };
    const prefix = `turn:${sessionId}:`;
    if (
      input.turnId != null &&
      (input.turnId.length > 256 ||
        !input.turnId.startsWith(prefix) ||
        !/^[1-9]\d*$/u.test(input.turnId.slice(prefix.length)))
    )
      return { ok: false as const, reason: "Use a turn ID from this session or omit it." };
    if (!input.discardRest && state.pins.length >= MAX_PINS)
      return { ok: false as const, reason: "Scratchpad full. Ask which finding to discard." };
    const fields = this.#fields(input, secrets);
    if (!fields.label || !fields.summary)
      return { ok: false as const, reason: "A label and summary are required." };
    if (input.discardRest) {
      state.pins = [];
      state.pinsOnly = true;
      state.exchanges = [];
    }
    const pin: AnalysisPinView = {
      findingId: `pin:${state.epoch}:${++state.sequence}`,
      ...fields,
      certainty: input.certainty ?? "uncertain",
      pinnedAtMs: Date.now(),
    };
    state.pins.push(pin);
    this.#notify(sessionId);
    return { ok: true as const, pin: { ...pin }, pinsOnly: state.pinsOnly };
  }

  discard(sessionId: string, input: DiscardInput) {
    const state = this.#sessions.get(sessionId);
    if (
      !state ||
      [input.findingId, input.discardAll, input.discardUnpinned].filter(Boolean).length !== 1
    )
      return {
        ok: false as const,
        reason: "Select exactly one discard target in an active analysis epoch.",
      };
    if (input.findingId) {
      const index = state.pins.findIndex((pin) => pin.findingId === input.findingId);
      if (index < 0) return { ok: false as const, reason: "Finding not found." };
      state.pins.splice(index, 1);
    } else {
      if (input.discardAll) state.pins = [];
      state.pinsOnly = true;
      state.exchanges = [];
    }
    this.#notify(sessionId);
    return { ok: true as const, pinsOnly: state.pinsOnly, remaining: state.pins.length };
  }

  #exchange(item: ActiveAnalysisExchange, extra: string[] = []) {
    const safe = sanitize(item, extra.length ? [...this.#secrets, ...extra] : this.#secrets);
    return { question: String(safe.question).trim(), answer: String(safe.answer).trim() };
  }

  recordExchange(sessionId: string, item: ActiveAnalysisExchange, secrets: string[]) {
    const state = this.#sessions.get(sessionId);
    if (!state || state.pinsOnly) return;
    const exchange = this.#exchange(item, secrets);
    if (!exchange.answer) return;
    state.exchanges.push(exchange);
    if (state.exchanges.length > MAX_RETAINED_EXCHANGES) state.exchanges.shift();
  }

  #recent(sessionId: string) {
    return (this.#sessions.get(sessionId)?.exchanges ?? []).map((item) => this.#exchange(item));
  }

  summarize(sessionId: string) {
    const state = this.#sessions.get(sessionId);
    const pins = this.listPins(sessionId);
    return {
      ...(pins.length === 0 && { status: "Nothing pinned." }),
      confirmed: pins.filter((pin) => pin.certainty === "confirmed"),
      uncertain: pins.filter((pin) => pin.certainty === "uncertain"),
      pinsOnly: state?.pinsOnly ?? false,
      recentExchanges: this.#recent(sessionId),
    };
  }

  takeaway(sessionId: string) {
    const pins = this.listPins(sessionId);
    const exchanges = this.#recent(sessionId);
    if (!pins.length) return formatExitTakeaway(exchanges);
    const findings = formatPins(pins);
    const recent = formatExitTakeaway(exchanges, MAX_EXIT_TAKEAWAY_CHARS - findings.length - 1);
    return recent ? findings + "\n" + recent : findings;
  }
}
