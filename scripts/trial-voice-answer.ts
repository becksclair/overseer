import { conversation, type VoiceEvent } from "./voice-transcript.ts";

type Speech = { at: number; text: string };
type Trial = {
  expectedAnswer: string;
  callbackAt: number;
  voiceEvents: readonly VoiceEvent[];
  receivedAudioBytes?: number;
  playout?: readonly Speech[];
};

function words(text: string) {
  return text
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .replaceAll(/\b0\b/gu, "zero")
    .replaceAll(/\b1\b/gu, "one")
    .trim();
}

// Strip only known leading cues. A line can contain both a hum and a verdict.
const cues =
  /^(?:(?:hums?|humming|h*m+h?|doo|too|o+h|oop|um+|let me check|one (?:sec(?:ond)?|moment)|let s see+|come on(?: you)?|be nice to me|don t you dare|okay where are you where are you|o?kay|stay there)(?: |$))+/u;
const verdict = /\b(?:yes|no|none|zero|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\b/u;

function ordered(lines: readonly { at: number }[]) {
  return lines.every(({ at }, i) => Number.isFinite(at) && (i === 0 || lines[i - 1]!.at <= at));
}

/**
 * Score a "say just the count" trial (zero or one) from question through quiet tail.
 * After measureVoicePair matches, supply the matching delegation's sent time as callbackAt
 * (created_at plus callbackMs). Browser confirmation can trail the first transcript delta.
 * The only other commentary must be the two working cues. Align the daemon timestamp,
 * browser events and all listener annotations for the assistant to the same
 * clock using the original recording. Split cues and facts at their own onsets. Omit
 * playout if alignment is uncertain. Neither bytes nor transcript arrival prove playout.
 */
export function checkDelayedVoiceAnswer(trial: Trial) {
  const { callbackAt, voiceEvents, receivedAudioBytes, playout } = trial;
  const expected = words(trial.expectedAnswer);
  const commentary = voiceEvents.filter((event) => event.type === "session.commentary.appended");
  const delayed =
    commentary.length === 3 &&
    commentary[0]!.at >= 0 &&
    commentary[0]!.at < commentary[1]!.at &&
    commentary[1]!.at < callbackAt &&
    Number.isFinite(callbackAt) &&
    Number.isFinite(commentary[2]!.at) &&
    commentary[2]!.at >= callbackAt;

  function score(lines?: readonly Speech[]) {
    if (!delayed || (expected !== "zero" && expected !== "one") || !lines || !ordered(lines))
      return { outcome: "unverified" };

    let match: { outcome: "matched"; afterCallbackMs?: number } | undefined;
    let uncertain = false;
    for (const { at, text } of lines) {
      const phrase = words(text);
      if (match && phrase) return { outcome: "mismatch" };
      const answer = phrase.replace(cues, "");
      if (!answer) continue;
      if (answer !== expected && !verdict.test(answer)) {
        uncertain = true;
        continue;
      }
      if (at <= callbackAt) return { outcome: "early" };
      if (answer !== expected) return { outcome: "mismatch" };

      // A grouped line's timestamp can belong to a leading wait cue.
      match = { outcome: "matched" };
      if (answer === phrase) match.afterCallbackMs = at - callbackAt;
    }
    if (uncertain) return { outcome: "unverified" };
    return match ?? { outcome: "mismatch" };
  }

  // Group the two sides separately. A waiting cue cannot date the answer, and a
  // word straddling the send must not be reconstructed as a timely answer.
  const transcript = ordered(voiceEvents)
    ? [
        ...conversation(voiceEvents.filter((event) => event.at <= callbackAt)),
        ...conversation(voiceEvents.filter((event) => event.at > callbackAt)),
      ].filter((line) => line.who === "Kate")
    : undefined;
  return {
    transcript: score(transcript),
    playout: score(playout),
    receivedAudioBytes,
  };
}
