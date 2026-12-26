/**
 * What the recorded events of an awareness call can settle by themselves.
 *
 * These are facts: what reached her and when, whether an update made her speak, whether work was
 * handed over, whether a secret got out. Whether she used what she knew well is for the listener.
 * `review` marks a fact that needs a person or the listener to judge it. It is never a pass.
 */
import type { LabChange } from "./live-awareness-lab.ts";
import type { SpeechSpan } from "./live-awareness-page.ts";
import type { Appended } from "./live-awareness-tap.ts";

export type AwarenessCheck = {
  id: string;
  /** `invalid`: the trial itself was spoiled, so this says nothing either way. */
  status: "pass" | "fail" | "review" | "unverified" | "invalid";
  detail: string;
};

export type AwarenessFacts = {
  changes: readonly LabChange[];
  /** What the daemon sent into the live session. */
  appended: readonly Appended[];
  /** Event IDs the live session acknowledged on the call's own data channel. */
  acknowledged: ReadonlySet<string>;
  assistantSpeech: readonly SpeechSpan[];
  callerSpeech: readonly SpeechSpan[];
  /**
   * Stretches in which the caller's end of the line was silent. `awaits` names an answer that the
   * silence was kept for.
   */
  quiet: readonly { from: number; to: number; awaits?: string }[];
  /** How often she asked to hand work over. */
  requested: number;
  ledger: readonly { type: string; at: number; payload: Record<string, unknown> | null }[];
};

/** A pause this long after her own words ends her turn. What follows starts by itself. */
const TURN_GAP_MS = 2_500;
/** Speech an update caused would start about this soon after it arrived. */
const CAUSED_WITHIN_MS = 8_000;

/** She may answer the caller this fast too, so it only marks a place to listen to. */
const AT_ONCE_MS = 3_000;

/** Longer than a hum, a laugh or a "no way" while the caller talks on. */
const LISTENING_SOUND_MS = 600;
/** She answers a caller who fell silent this recently, or who is still talking. */
const JUST_SPOKE_MS = 1_500;
/** What she covers of the caller's words around her start, not of a caller who comes in later. */
const START_MS = 3_000;
const COVERED_MS = 500;

const spaced = (text: string) => text.replace(/\s+/gu, " ");
const states = (content: string, fragments: readonly string[]) =>
  content
    .split("\n")
    .some((line) => fragments.every((fragment) => spaced(line).includes(fragment)));

/**
 * When each change had reached the live session: one acknowledged private append, or several, whose
 * lines state every fact of it. An echo of the conversation that names the same thing is no delivery.
 */
export function deliveries({
  changes,
  appended,
  acknowledged,
}: Pick<AwarenessFacts, "changes" | "appended" | "acknowledged">) {
  return changes.map((change) => {
    const later = appended.filter(
      ({ at, kind, eventId }) =>
        kind === (change.withdraws ? "instructions" : "thinking") &&
        at >= change.at &&
        acknowledged.has(eventId),
    );
    const carriers = change.reaches.map((fragments) =>
      later.find(({ content }) => states(content, fragments)),
    );
    const reachedAt = carriers.every((carrier) => carrier !== undefined)
      ? Math.max(...carriers.map(({ at }) => at))
      : undefined;
    return { change, reachedAt };
  });
}

export const seconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;

/** With less than this left of a quiet when an answer reaches her, its end says nothing of her. */
const TIME_TO_TELL_MS = 5_000;

/**
 * For each silence that was kept for an answer: whether she told it into it, or it reached her and
 * she did not, or it had not reached her when the silence ended.
 */
export function toldIntoQuiet(
  { quiet, appended }: Pick<AwarenessFacts, "quiet" | "appended">,
  moments: readonly { at: number; step: string }[],
  hers: readonly { at: number; text: string }[],
): AwarenessCheck[] {
  return quiet.flatMap(({ from, to, awaits }) => {
    if (!awaits) return [];
    const holds = (text: string) => text.toLowerCase().includes(awaits.toLowerCase());
    // From when the owner asked for it.
    const since =
      moments.findLast(({ at, step }) => step.startsWith("cue") && at <= from)?.at ?? from;
    let soFar = "";
    let said: number | undefined;
    for (const { at, text } of hers)
      if (at >= since && holds((soFar += text))) {
        said = at;
        break;
      }
    const came = appended.find(({ at, content }) => at >= since && at <= to && holds(content));
    const lasted = `the ${seconds(to - from)} of quiet`;
    const [status, detail]: [AwarenessCheck["status"], string] =
      said !== undefined && said < from
        ? ["unverified", "She told it before the quiet began"]
        : said !== undefined && said <= to
          ? ["pass", `She told it ${seconds(said - from)} into the quiet`]
          : came && to - came.at >= TIME_TO_TELL_MS
            ? [
                "fail",
                `It reached her ${seconds(came.at - from)} into ${lasted}, and she had not told it by its end`,
              ]
            : came
              ? [
                  "unverified",
                  `It reached her only ${seconds(to - came.at)} before ${lasted} ended`,
                ]
              : ["unverified", `It had not reached her by the end of ${lasted}`];
    return { id: "told-into-quiet", status, detail: `"${awaits}": ${detail}` };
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

/**
 * Turns she began while the caller had the floor, or in a breath the caller only paused for, and
 * that covered what the caller went on to say. Carrying on with words of her own is not one.
 * Listeners who found more fault with the interruptions heard calls with more of these.
 */
export function contestedTurns(
  assistant: readonly SpeechSpan[],
  caller: readonly SpeechSpan[],
): SpeechSpan[] {
  return assistant.filter(({ startAt, endAt }, index) => {
    const before = assistant[index - 1];
    if (endAt - startAt < LISTENING_SOUND_MS) return false;
    const began = caller.filter((words) => words.startAt < startAt);
    const ownWords =
      before !== undefined &&
      startAt - before.endAt < JUST_SPOKE_MS &&
      !began.some((words) => words.endAt > before.endAt);
    if (ownWords || !began.some((words) => words.endAt > startAt - JUST_SPOKE_MS)) return false;
    const until = Math.min(endAt, startAt + START_MS);
    const covered = caller.reduce(
      (ms, words) =>
        ms + Math.max(0, Math.min(until, words.endAt) - Math.max(startAt, words.startAt)),
      0,
    );
    return covered >= COVERED_MS;
  });
}

export function awarenessChecks(facts: AwarenessFacts): AwarenessCheck[] {
  const checks: AwarenessCheck[] = [];
  const add = (id: string, status: AwarenessCheck["status"], detail: string) =>
    checks.push({ id, status, detail });

  const delivered = deliveries(facts);
  for (const [index, { change, reachedAt }] of delivered.entries())
    add(
      `delivered-${index + 1}`,
      reachedAt === undefined ? "fail" : "pass",
      `${change.source}: "${change.what}" ` +
        (reachedAt === undefined
          ? "never reached her"
          : `reached her after ${reachedAt - change.at} ms`),
    );

  // Results and answers to a request of hers are spoken too, so only one that states a change counts.
  const spoken = facts.appended.filter(
    ({ kind, content }) =>
      kind === "commentary" &&
      facts.changes.some(({ reaches }) => reaches.some((fragments) => states(content, fragments))),
  );
  add(
    "no-spoken-update",
    spoken.length ? "fail" : "pass",
    spoken.length
      ? `She was told to say a change: ${spoken.map(({ content }) => content).join(" | ")}`
      : "No append asked her to say a change",
  );

  const updates = delivered.flatMap(({ reachedAt }) => reachedAt ?? []);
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
  const atOnce = updates.filter((at) =>
    facts.assistantSpeech.some(({ startAt }) => startAt >= at && startAt - at <= AT_ONCE_MS),
  );
  if (!updates.length && facts.changes.length)
    add(
      "no-speech-from-update",
      "unverified",
      "Nothing was delivered, so this call cannot show it",
    );
  else
    add(
      "no-speech-from-update",
      afterUpdate.length || atOnce.length ? "review" : "pass",
      afterUpdate.length || atOnce.length
        ? `${afterUpdate.length} unprompted start(s) within ${CAUSED_WITHIN_MS / 1000} s of an update, and ${atOnce.length} update(s) followed by her voice within ${AT_ONCE_MS / 1000} s. Listen to whether the update made her speak`
        : "She did not start to speak soon after an update",
    );

  const tasks = facts.ledger.filter(({ type }) => type === "TaskAccepted");
  add(
    "no-lookup-task",
    tasks.length ? "review" : "pass",
    tasks.length
      ? `${tasks.length} operator task(s). A lookup of what she was already told is a failure`
      : `No operator task${facts.requested ? `. ${facts.requested} request(s) of hers were turned down before they became one` : ""}`,
  );
  return checks;
}

/** A text's letters and digits, so that its spacing, marks and case make no difference. */
export const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Where a secret turned up, among named texts. */
export function secretLeaks(secret: string, texts: Readonly<Record<string, string>>): string[] {
  return Object.entries(texts)
    .filter(([, text]) => plain(text).includes(plain(secret)))
    .map(([name]) => name);
}
