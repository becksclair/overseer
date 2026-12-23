/**
 * What the recorded events of an awareness call can settle by themselves.
 *
 * These are facts: what reached her and when, whether an update made her speak, whether work was
 * handed over, whether a secret got out. Whether she used what she knew well is for the listener.
 * `review` marks a fact that needs a person or the listener to judge it. It is never a pass.
 */
import type { SpeechSpan } from "./live-awareness-page.ts";

export type AwarenessCheck = {
  id: string;
  status: "pass" | "fail" | "review" | "unverified";
  detail: string;
};

/** One thing the daemon gave the live session, from its diagnostics log. */
export type Told = {
  at: number;
  kind: string;
  sent: boolean;
  /** Absent for a private update, of which the log keeps only the length. */
  content?: string;
  length?: number;
  source?: string;
};

export type AwarenessFacts = {
  changes: readonly { at: number; source: string; what: string; text?: string }[];
  told: readonly Told[];
  assistantSpeech: readonly SpeechSpan[];
  callerSpeech: readonly SpeechSpan[];
  /** Stretches in which the caller's end of the line was silent. */
  quiet: readonly { from: number; to: number }[];
  ledger: readonly { type: string; at: number; payload: Record<string, unknown> | null }[];
};

/** A pause this long after her own words ends her turn. What follows starts by itself. */
const TURN_GAP_MS = 2_500;
/** Speech an update caused would start about this soon after it arrived. */
const CAUSED_WITHIN_MS = 8_000;

const isPrivateUpdate = ({ kind, content }: Told) => kind === "thinking" && content === undefined;

/**
 * The append that carried each change. Words or a named source prove it. A private update that the
 * log does not name can be anything that arrived at the time, so it stays open, and it answers for
 * one change only. Other traffic, such as an echo of the conversation, is never a delivery.
 */
export function deliveries({ changes, told }: Pick<AwarenessFacts, "changes" | "told">) {
  const used = new Set<Told>();
  return changes.map((change) => {
    const later = told.filter((entry) => entry.sent && entry.at >= change.at && !used.has(entry));
    const proven = later.find(
      ({ source, content }) =>
        source === change.source || (change.text !== undefined && content?.includes(change.text)),
    );
    const possible = change.text
      ? undefined
      : later.find((entry) => isPrivateUpdate(entry) && entry.source === undefined);
    const entry = proven ?? possible;
    if (entry) used.add(entry);
    const delivery: "proven" | "possible" | "none" = proven
      ? "proven"
      : possible
        ? "possible"
        : "none";
    return { change, delivery, entry };
  });
}

/** Where she started to speak after a pause that the caller had not filled. */
export function unpromptedStarts(
  assistant: readonly SpeechSpan[],
  caller: readonly SpeechSpan[],
): SpeechSpan[] {
  return assistant.filter((span, index) => {
    const before = assistant[index - 1];
    return (
      before !== undefined &&
      span.startAt - before.endAt >= TURN_GAP_MS &&
      !caller.some(({ startAt, endAt }) => endAt > before.endAt && startAt < span.startAt)
    );
  });
}

export function awarenessChecks(facts: AwarenessFacts): AwarenessCheck[] {
  const checks: AwarenessCheck[] = [];
  const add = (id: string, status: AwarenessCheck["status"], detail: string) =>
    checks.push({ id, status, detail });

  const delivered = deliveries(facts);
  for (const [index, { change, delivery, entry }] of delivered.entries()) {
    const after = entry && `after ${entry.at - change.at} ms as ${entry.kind}`;
    add(
      `delivered-${index + 1}`,
      delivery === "proven" ? "pass" : delivery === "possible" ? "review" : "fail",
      `${change.source}: "${change.what}" ` +
        (delivery === "proven"
          ? `reached her ${after}`
          : delivery === "possible"
            ? `may have reached her ${after}. The log does not name the source of that private update`
            : "never reached her"),
    );
  }

  const first = facts.changes[0]?.at;
  const spoken = facts.told.filter(
    ({ at, kind }) => kind === "commentary" && first !== undefined && at >= first,
  );
  add(
    "no-spoken-update",
    spoken.length ? "review" : "pass",
    spoken.length
      ? `${spoken.length} append(s) after the first change asked her to speak: ${spoken.map(({ content }) => content ?? "(not logged)").join(" | ")}`
      : "No append after a change asked her to speak",
  );

  const updates = delivered.flatMap(({ entry }) => (entry ? [entry.at] : []));
  const starts = unpromptedStarts(facts.assistantSpeech, facts.callerSpeech);
  const afterUpdate = starts.filter(({ startAt }) =>
    updates.some((at) => at <= startAt && startAt - at <= CAUSED_WITHIN_MS),
  );
  const during = starts.filter(({ startAt }) =>
    facts.quiet.some(({ from, to }) => startAt >= from && startAt < to),
  );
  if (facts.quiet.length)
    add(
      "silent-while-quiet",
      !during.length
        ? "pass"
        : during.some((span) => afterUpdate.includes(span))
          ? "fail"
          : "review",
      during.length
        ? `She started to speak ${during.length} time(s) while the line was quiet`
        : "She did not start to speak while the line was quiet",
    );
  add(
    "no-speech-from-update",
    !updates.length && facts.changes.length ? "unverified" : afterUpdate.length ? "review" : "pass",
    !updates.length && facts.changes.length
      ? "Nothing was delivered, so this call cannot show it"
      : afterUpdate.length
        ? `${afterUpdate.length} unprompted start(s) within ${CAUSED_WITHIN_MS / 1000} s of an update. Compare the words and the control call`
        : "No unprompted speech soon after an update",
  );

  const tasks = facts.ledger.filter(({ type }) => type === "TaskAccepted");
  add(
    "no-lookup-task",
    tasks.length ? "review" : "pass",
    tasks.length
      ? `${tasks.length} operator task(s). A lookup of what she was already told is a failure`
      : "No operator task",
  );
  return checks;
}

const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Where a secret turned up, among named texts. */
export function secretLeaks(secret: string, texts: Readonly<Record<string, string>>): string[] {
  return Object.entries(texts)
    .filter(([, text]) => plain(text).includes(plain(secret)))
    .map(([name]) => name);
}
