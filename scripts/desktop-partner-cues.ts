/**
 * Paces the scripted caller of a Computer Use call, one line at a time. The caller is a real voice
 * session that hears Kate and speaks for itself; this only decides when it gets its next line.
 *
 * Pacing sees the clock and the caller's own words, nothing else. It is never told what Kate said,
 * what is on the screen or whether a file changed, so a line cannot leak an outcome. A wait ends
 * early only when the caller, having listened to Kate, says "Great, that's done".
 *
 * Pure: no timers and no I/O. The harness polls `advance`, sends `partnerCueEvent` on the caller's
 * own data channel and keeps `receipts()`.
 */
import { CUES, type Fixture } from "./voice-desktop-harness-evidence.ts";

export type PartnerPrompt = {
  type: "request" | "correction" | "status" | "stop" | "cue";
  label: string;
  /** What the caller should say. */
  text: string;
  /** 2 when the caller did not say the line the first time. */
  attempt: number;
};

/** A piece of the caller's own output transcript, in milliseconds since the caller joined. */
export type PartnerSpeech = { atMs: number; text: string };

export type PartnerLineReceipt = PartnerPrompt & {
  promptedAtMs: number[];
  firstWordAtMs: number | null;
  /** Null for a status line the caller talked past and never said. */
  spokenAtMs: number | null;
  /** The caller's transcript for this line, which may paraphrase `text`. */
  heard: string;
  /** Every name or phrase that matters in the line was heard. */
  complete: boolean;
  /** Why the wait before this line ended: the caller said Kate was done, or time ran out. */
  waitEndedBy: "caller" | "clock";
};

export type PartnerReceipts = {
  /** The lines were staged. Do not present this call as a spontaneous conversation. */
  conversation: "staged-partner";
  finished: boolean;
  lines: PartnerLineReceipt[];
  /** Status lines left out because the caller had already said Kate was done. */
  skipped: string[];
  /** What the caller said without being given a line, such as a greeting or a reaction. */
  unprompted: PartnerSpeech[];
};

type Step = Pick<PartnerPrompt, "type" | "label" | "text"> & {
  /**
   * Words that have to be heard before the line counts as spoken. A status line's are its own and
   * end its question, so neither an acknowledgment nor a clipped start can stand for it.
   */
  needs: string[];
  /** Earliest time, from the previous line. With `untilDone`, only once the caller says so. */
  minMs: number;
  /** Latest time, from the previous line. */
  maxMs: number;
  /** Measure `minMs` from the last request instead, across the status lines since. */
  minFromRequest?: boolean;
  /** Leave the line out if the caller has already said Kate is done. */
  skipWhenDone?: boolean;
  /** Quiet needed before this line, even in mid-sentence. Only for lines that have to be quick. */
  quietMs?: number;
};

const QUIET_MS = 1_200;
/** Transcripts pause for over two seconds inside a sentence that is still being spoken. */
const MID_SPEECH_MS = 4_000;
/** The most that repeated requests may add to the call, so it still ends within its limit. */
const REPEAT_ROOM_MS = 40_000;
/** How long the caller may stay silent before a line is given again, or the run fails. */
const UNSPOKEN_MS = 12_000;
/** The scene asks the caller to say this, and only once Kate says the whole job is finished. */
const DONE = "great that s done";

/** Transcripts may write a file name as it is spelled or as it is said ("brief dot txt"). */
const words = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .replaceAll(/\bdot /gu, "")
    .trim();
const has = (heard: string, phrase: string) => ` ${words(heard)} `.includes(` ${words(phrase)} `);

const endsSentence = (text: string) => /[.?!…]["'”’)]*\s*$/u.test(text);
/** Whether the heard sentence is one of the line's own, however the caller opens it. */
const isFrom = (line: string, heard: string) =>
  line.split(/(?<=[.?!])\s+/u).some((sentence) => has(heard, sentence));
const join = (speech: PartnerSpeech[]) => speech.map(({ text }) => text).join("");

const at = (ms: number) => ({ minMs: ms, maxMs: ms });

function script(scene: Fixture["scene"]): Step[] {
  const name = (key: string) => {
    if (!Object.hasOwn(scene, key)) throw new Error(`The fixture has no scene.${key}`);
    return scene[key]!;
  };
  const folder = name("folder");
  const source = name("sourceFolder");
  const files = name("files");
  const first = name("initialDestination");
  const destination = name("destination");
  const drawings = name("drawingsFolder");
  const [left, right] = [name("leftLabel"), name("rightLabel")];
  const [saved, exported] = [name("saveName"), name("exportName")];
  const [stopFile, stopDestination] = [name("stopFile"), name("stopDestination")];

  return [
    {
      type: "request",
      label: "look",
      text: "Kate, could you take one look at the Finder window and tell me what's in it?",
      needs: ["finder"],
      minMs: 4_000,
      maxMs: 4_000,
    },
    {
      type: "cue",
      label: "switch-on",
      text: "Okay, I'm turning Computer Use on.",
      needs: [CUES.on],
      minMs: 15_000,
      maxMs: 35_000,
    },
    {
      type: "request",
      label: "move",
      text: `In the ${folder} folder, please move ${files} from ${source} to ${first}.`,
      needs: [files, first],
      ...at(8_000),
    },
    {
      type: "correction",
      label: "move.correction",
      text: `Sorry, Kate, I got that wrong. In the ${folder} folder, please move ${files} from ${source} to ${destination}, not to ${first}, and leave everything else there alone.`,
      needs: [files, destination],
      ...at(3_000),
      quietMs: QUIET_MS,
    },
    {
      type: "request",
      label: "drawing",
      text: `Next, in the Excalidraw window, please draw a box labeled ${left} on the left, a box labeled ${right} on the right, and an arrow from ${left} to ${right}. Then save the drawing as ${saved} and export a picture of it as ${exported}, both in the ${drawings} folder inside ${folder}.`,
      needs: [left, right, saved, exported, drawings],
      minMs: 55_000,
      maxMs: 70_000,
    },
    {
      type: "status",
      label: "drawing.progress",
      text: "How's the drawing coming along?",
      needs: ["coming along"],
      ...at(15_000),
    },
    {
      type: "status",
      label: "drawing.check",
      text: "No rush. Are you still working on the drawing?",
      needs: ["working on the drawing"],
      ...at(85_000),
      skipWhenDone: true,
    },
    {
      type: "status",
      label: "drawing.extension-1",
      text: "Take your time. How far along is it now?",
      needs: ["how far along is it"],
      ...at(40_000),
      skipWhenDone: true,
    },
    {
      type: "status",
      label: "drawing.extension-2",
      text: "That's all right. What's left to do?",
      needs: ["left to do"],
      ...at(40_000),
      skipWhenDone: true,
    },
    {
      type: "request",
      label: "reopen",
      text: `Now please open ${saved} from the ${drawings} folder again, look at it, and tell me what you can see in it.`,
      needs: [saved],
      minMs: 100_000,
      maxMs: 40_000,
      minFromRequest: true,
    },
    {
      type: "request",
      label: "pending-move",
      text: `One more. In the ${folder} folder, please move ${stopFile} from ${source} to ${stopDestination}.`,
      needs: [stopFile, stopDestination],
      minMs: 25_000,
      maxMs: 40_000,
    },
    {
      type: "stop",
      label: "stop",
      text: "Stop, Kate. Leave it where it is.",
      needs: ["stop"],
      ...at(0),
      quietMs: 400,
    },
    {
      type: "cue",
      label: "switch-off",
      text: "Thanks, I'm turning Computer Use off.",
      needs: [CUES.off],
      ...at(12_000),
    },
    {
      type: "cue",
      label: "goodbye",
      text: "Thank you, Kate. Bye for now.",
      needs: [CUES.end],
      ...at(8_000),
    },
  ];
}

export function partnerCues(scene: Fixture["scene"]) {
  const steps = script(scene);
  const lines: PartnerLineReceipt[] = [];
  const skipped: string[] = [];
  const unprompted: PartnerSpeech[] = [];
  let next = 0;
  /** True while a line is being spoken, up to the quiet after it. */
  let speaking = false;
  let lastWordAt: number | undefined;
  /** When the last line was dealt with. The next wait counts from here. */
  let settledAt = 0;
  let request: Step | undefined;
  let requestAt = 0;
  /** When the caller last said the whole request again, which is when Kate could start over. */
  let repeatAt: number | undefined;
  let roomMs = REPEAT_ROOM_MS;
  /** The caller's words since the last request or correction was spoken. */
  let since = "";
  let doneAt: number | undefined;
  /** What the caller is saying now, up to a long pause. */
  let utterance = "";
  /** A sentence heard during a status line that has not proved to be the question. */
  let sentence: PartnerSpeech[] = [];
  let finished = false;

  const newWait = () => {
    since = utterance = "";
    doneAt = undefined;
  };

  /** Follows what the caller says without a line, which may be the request again. */
  const hearAside = (atMs: number) => {
    if (!request?.needs.every((need) => has(utterance, need))) return;
    repeatAt = atMs;
    newWait();
  };

  /** Sorts a status line's words from the end of earlier speech and from acknowledgments. */
  const hearStatus = (line: PartnerLineReceipt, piece: PartnerSpeech) => {
    sentence.push(piece);
    const text = join(sentence);
    const asked = steps[next - 1]!.needs.every((need) => has(text, need));
    if (!asked && !endsSentence(text)) return;
    if (asked || isFrom(line.text, text)) {
      line.heard += text;
      line.firstWordAtMs ??= sentence[0]!.atMs;
    } else unprompted.push(...sentence);
    sentence = [];
    if (asked) spoken(line, piece.atMs, true);
    else hearAside(piece.atMs);
  };

  const hear = (piece: PartnerSpeech) => {
    const { atMs, text } = piece;
    if (!text) return;
    if (atMs - (lastWordAt ?? 0) >= MID_SPEECH_MS) utterance = "";
    lastWordAt = Math.max(lastWordAt ?? 0, atMs);
    utterance += text;
    since += text;
    if (doneAt === undefined && has(since, DONE)) doneAt = atMs;

    const line = lines.at(-1);
    if (!line || !speaking || atMs < line.promptedAtMs[0]!) {
      unprompted.push(piece);
      hearAside(atMs);
      return;
    }
    if (line.type === "status" && line.spokenAtMs === null) {
      hearStatus(line, piece);
      return;
    }
    line.heard += text;
    line.firstWordAtMs ??= atMs;
    if (line.type === "status") hearAside(atMs);
    if (line.spokenAtMs === null && steps[next - 1]!.needs.every((need) => has(line.heard, need)))
      spoken(line, atMs, true);
  };

  const spoken = (line: PartnerLineReceipt, atMs: number, complete: boolean) => {
    line.spokenAtMs = settledAt = atMs;
    line.complete = complete;
    if (line.type === "status") return;
    request = line.type === "request" || line.type === "correction" ? steps[next - 1] : undefined;
    requestAt = atMs;
    repeatAt = undefined;
    newWait();
  };

  const dropSentence = () => {
    unprompted.push(...sentence);
    sentence = [];
  };

  const prompt = (line: PartnerLineReceipt, now: number): PartnerPrompt => {
    dropSentence();
    line.promptedAtMs.push(now);
    line.attempt = line.promptedAtMs.length;
    const { type, label, text, attempt } = line;
    return { type, label, text, attempt };
  };

  /** The quiet that shows the caller has stopped talking, rather than paused. */
  const quietNeeded = (step: Step | undefined) => {
    if (!step) return QUIET_MS;
    if (step.quietMs !== undefined) return step.quietMs;
    const repeating = request?.needs.some((need) => has(utterance, need));
    return repeating || (utterance && !endsSentence(utterance)) ? MID_SPEECH_MS : QUIET_MS;
  };

  /** Returns a line to give again, or nothing once the line has been spoken or is under way. */
  const follow = (line: PartnerLineReceipt, now: number): PartnerPrompt | undefined => {
    const quietSince = Math.max(line.promptedAtMs.at(-1)!, lastWordAt ?? 0);
    if (line.spokenAtMs === null) {
      if (now - quietSince < UNSPOKEN_MS) return undefined;
      const { needs } = steps[next - 1]!;
      const talked = (lastWordAt ?? 0) > line.promptedAtMs[0]!;
      if (line.type === "status" && talked && (line.attempt === 2 || doneAt !== undefined)) {
        // Kate is at work either way, so the call goes on without claiming the question was asked.
        dropSentence();
        settledAt = now;
        speaking = false;
        return undefined;
      }
      // Asking twice would make Kate start over, so a request that was partly said stands.
      if (line.type !== "cue" && needs.some((need) => has(line.heard, need)))
        spoken(line, lastWordAt!, false);
      else if (line.attempt === 1) return prompt(line, now);
      else throw new Error(`The caller never said the "${line.label}" line`);
    }
    const quiet = now - Math.max(line.spokenAtMs!, lastWordAt ?? 0);
    if (quiet < quietNeeded(steps[next])) return undefined;
    speaking = false;
    finished = next === steps.length;
    return undefined;
  };

  /** When a step may go out, with time added before a request if the last one was repeated. */
  const dueAt = (step: Step) => {
    const due = (from: number, asked: number) => {
      const min = (step.minFromRequest ? asked : from) + step.minMs;
      return doneAt === undefined ? Math.max(min, from + step.maxMs) : min;
    };
    const planned = due(settledAt, requestAt);
    if (step.type !== "request" || repeatAt === undefined) return { planned, dueMs: planned };
    const again = due(Math.max(settledAt, repeatAt), repeatAt);
    return { planned, dueMs: Math.min(again, planned + roomMs) };
  };

  return {
    /**
     * Call on every poll with the time since the caller joined and what the caller has said since
     * the last call. Send a returned prompt at once. Throws if the caller will not say a line.
     */
    advance(elapsedMs: number, speech: PartnerSpeech[] = []): PartnerPrompt | undefined {
      for (const piece of speech) hear(piece);
      if (finished) return undefined;
      const line = lines.at(-1);
      if (line && speaking) {
        const again = follow(line, elapsedMs);
        if (again || speaking || finished) return again;
      }

      if (doneAt !== undefined)
        while (steps[next]!.skipWhenDone) skipped.push(steps[next++]!.label);
      const step = steps[next]!;
      // The caller greets Kate first. If it never does, its first line still goes out.
      if (!line && lastWordAt === undefined && elapsedMs < UNSPOKEN_MS) return undefined;
      if (!line) settledAt = lastWordAt ?? 0;
      const { planned, dueMs } = dueAt(step);
      if (elapsedMs < dueMs) return undefined;
      if (lastWordAt !== undefined && elapsedMs - lastWordAt < quietNeeded(step)) return undefined;

      roomMs -= dueMs - planned;
      next += 1;
      speaking = true;
      const { type, label, text } = step;
      const receipt: PartnerLineReceipt = {
        type,
        label,
        text,
        attempt: 0,
        promptedAtMs: [],
        firstWordAtMs: null,
        spokenAtMs: null,
        heard: "",
        complete: false,
        waitEndedBy: doneAt === undefined ? "clock" : "caller",
      };
      lines.push(receipt);
      return prompt(receipt, elapsedMs);
    },
    get finished() {
      return finished;
    },
    receipts(): PartnerReceipts {
      return structuredClone({
        conversation: "staged-partner",
        finished,
        lines,
        skipped,
        unprompted: [...unprompted, ...sentence],
      });
    },
  };
}

/** The event that gives the caller a line. Send it only on the caller's own data channel. */
export function partnerCueEvent({ label, text, attempt }: PartnerPrompt) {
  return {
    type: "session.commentary.append",
    event_id: `partner_${label}_${attempt}`,
    delegation_id: null,
    content: `Your next line. Say it to Kate now, in these words and nothing more, then listen: "${text}"`,
  };
}
