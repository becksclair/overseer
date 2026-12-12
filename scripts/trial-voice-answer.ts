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
const sounds = /^(?:(?:hums?|humming|h*m+|doo|too|o+h)(?: |$))+/u;
const aside =
  /^(?:let me check|one (?:sec(?:ond)?|moment)|let s see+|come on you|be nice to me|don t you dare|okay where are you where are you)(?: |$)/u;
const verdict = /\b(?:yes|no|none|zero|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\b/u;

/**
 * Score a "say just the count" trial (zero or one) from question through quiet tail.
 * After measureVoicePair, identify the terminal commentary independently (the trace omits
 * call IDs) and supply its trace time as callbackAt. The only other commentary must
 * be the two working cues. Align all listener annotations for the assistant to the same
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
    commentary[2]!.at === callbackAt;

  function score(lines?: readonly Speech[]) {
    if (!delayed || !expected || !lines || lines.some((line) => !Number.isFinite(line.at)))
      return { outcome: "unverified" };

    let match: { outcome: "matched"; afterCallbackMs?: number } | undefined;
    let uncertain = false;
    for (const { at, text } of lines) {
      const phrase = words(text);
      const answer = phrase.replace(sounds, "").replace(aside, "");
      if (!answer) continue;
      if (answer !== expected && !verdict.test(answer)) {
        uncertain = true;
        continue;
      }
      if (at <= callbackAt) return { outcome: "early" };
      if (match || answer !== expected) return { outcome: "mismatch" };

      // A grouped line's timestamp can belong to a leading wait cue.
      match = { outcome: "matched" };
      if (answer === phrase) match.afterCallbackMs = at - callbackAt;
    }
    if (uncertain) return { outcome: "unverified" };
    return match ?? { outcome: "mismatch" };
  }

  return {
    transcript: score(conversation(voiceEvents).filter((line) => line.who === "Kate")),
    playout: score(playout),
    receivedAudioBytes,
  };
}
