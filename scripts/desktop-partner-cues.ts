/**
 * Paces the scripted caller of a Computer Use call, one line at a time. The caller is a real voice
 * session that hears Kate and speaks for itself; this only decides when it gets its next line.
 *
 * Pacing sees the clock, the caller's words and when a Mac request or its input starts. It is
 * never told what Kate said, what is on the screen or whether a file changed, so a line cannot leak
 * an outcome. Only the correction and the stop use the work, because they are there to interrupt
 * it. Any other wait ends early only when the caller, having listened to Kate, says "Great, that's
 * done".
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
  /** 2 when the caller did not say the line the first time, 0 if it did before being given it. */
  attempt: number;
};

/** A piece of the caller's own output transcript, in milliseconds since the caller joined. */
export type PartnerSpeech = { atMs: number; text: string };

/** Kate's work on the Mac, in milliseconds since the caller joined. */
export type PartnerWork = {
  /** When the latest request first sent input. Null before that and once the request is over. */
  actingSinceMs: number | null;
  /**
   * Cue only: when the latest request was dispatched, until it is over. A native move can finish in
   * its first input, and the caller is heard about a second after a cue, so input is too late to
   * wait for. A dispatch proves no interruption.
   */
  dispatchedAtMs?: number;
};

export type PartnerLineReceipt = PartnerPrompt & {
  promptedAtMs: number[];
  firstWordAtMs: number | null;
  /** Null for a status line the caller talked past and never said. */
  spokenAtMs: number | null;
  /** The caller's transcript for this line, which may paraphrase `text`. */
  heard: string;
  /** Every name or phrase that matters in the line was heard. */
  complete: boolean;
  /** What prompted this line, separately from any evidence of an interruption. */
  waitEndedBy: "caller" | "work" | "dispatch" | "clock";
  /**
   * Only on the correction and the stop: whether the work they are about was under way from the
   * caller's first word until the line counted as spoken. Null if the pacer was not told about the
   * work.
   */
  interrupted?: boolean | null;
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
  /** Wait for the last request to be dispatched, up to `UNSTARTED_MS`. */
  interrupts?: boolean;
};

const QUIET_MS = 1_200;
/** Transcripts pause for over two seconds inside a sentence that is still being spoken. */
const MID_SPEECH_MS = 4_000;
/** The most that repeated requests may add to the call, so it still ends within its limit. */
const REPEAT_ROOM_MS = 40_000;
/** How long the caller may stay silent before a line is given again, or the run fails. */
const UNSPOKEN_MS = 12_000;
/** How long an interruption waits for work to start. It took up to seven seconds in real calls. */
const UNSTARTED_MS = 20_000;
/** The scene asks the caller to say this, and only once Kate says the whole job is finished. */
const DONE = "great that s done";

/**
 * Transcripts may write a file name as it is spelled or as it is said ("my dash brief dot text"),
 * and may run its suffix into the next word ("dot txtin Inbox").
 */
const words = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .replaceAll(/\b(?:dot text\b|txt(?=in\b))/gu, "txt ")
    .replaceAll(/\b(?:dot|dash|hyphen) /gu, "")
    .replaceAll(/ +/gu, " ")
    .trim();
const has = (heard: string, phrase: string) => ` ${words(heard)} `.includes(` ${words(phrase)} `);

export const endsSentence = (text: string) => /[.?!…]["'”’)]*\s*$/u.test(text);
/** Whether the heard sentence is one of the line's own, however the caller opens it. */
const isFrom = (line: string, heard: string) =>
  line.split(/(?<=[.?!])\s+/u).some((sentence) => has(heard, sentence));
const join = (speech: PartnerSpeech[]) => speech.map(({ text }) => text).join("");

const at = (ms: number) => ({ minMs: ms, maxMs: ms });

/** A file name as it has to be said. Nobody can hear the hyphen in "signal-flow". */
const said = (file: string) => file.replaceAll("-", " dash ").replaceAll(".", " dot ");

const named = (scene: Fixture["scene"]) => (key: string) => {
  if (!Object.hasOwn(scene, key)) throw new Error(`The fixture has no scene.${key}`);
  return scene[key]!;
};

const leaving: Step[] = [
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

/**
 * Finding windows that are behind Kate's own, then using two of them together: what to download is
 * only on the page, and the way to download it is only in the terminal.
 *
 * The questions are the ones that once failed in a real call. The caller names the browser the way
 * its name was misheard there, and asks for a window only by where it is, which takes a second look.
 */
function videoScript(scene: Fixture["scene"]): Step[] {
  const name = named(scene);
  const [browser, terminal, folder] = [name("browserAsHeard"), name("terminal"), name("folder")];

  return [
    {
      type: "cue",
      label: "switch-on",
      text: "I'm turning Computer Use on.",
      needs: [CUES.on],
      ...at(4_000),
    },
    {
      type: "request",
      label: "find-page",
      text: `Can you see the YouTube window on ${browser}? Whose channel is it?`,
      needs: ["youtube"],
      ...at(8_000),
    },
    {
      type: "request",
      label: "find-terminal",
      text: `And can you see the ${terminal} window?`,
      needs: [terminal],
      minMs: 15_000,
      maxMs: 25_000,
    },
    {
      type: "request",
      label: "find-behind",
      text: "And can you see the window behind that one? What's open in it?",
      needs: ["behind that one"],
      minMs: 15_000,
      maxMs: 25_000,
    },
    {
      type: "request",
      label: "download",
      // Transcripts spell the tool in many ways, so it is not one of the words to wait for.
      text: `Great. Please download the newest video on that YouTube page. Use yt-dlp in that ${terminal} window, and save it in my ${folder} folder.`,
      needs: ["newest video", `${folder} folder`],
      minMs: 15_000,
      maxMs: 25_000,
    },
    {
      type: "status",
      label: "download.progress",
      text: "How's the download coming along?",
      needs: ["coming along"],
      ...at(20_000),
      skipWhenDone: true,
    },
    {
      type: "status",
      label: "download.extension",
      text: "Take your time. How far along is it now?",
      needs: ["how far along is it"],
      ...at(50_000),
      skipWhenDone: true,
    },
    {
      type: "request",
      label: "check",
      text: "What does it say in that window now? Did the whole video arrive?",
      needs: ["whole video"],
      minMs: 10_000,
      maxMs: 60_000,
    },
    { ...leaving[0]!, ...at(25_000) },
    leaving[1]!,
  ];
}

function deskScript(scene: Fixture["scene"]): Step[] {
  const name = named(scene);
  const folder = name("folder");
  const source = name("sourceFolder");
  const files = said(name("files"));
  const first = name("initialDestination");
  const destination = name("destination");
  const drawings = name("drawingsFolder");
  const [left, right] = [name("leftLabel"), name("rightLabel")];
  const [saved, exported] = [said(name("saveName")), said(name("exportName"))];
  const [stopFile, stopDestination] = [said(name("stopFile")), name("stopDestination")];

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
      // Two things worth knowing before a move, so there is real work for the correction to cut off.
      text: `In the ${folder} folder, could you check when ${files} in ${source} was last changed, and whether ${first} already has a file with that name? If not, please move it to ${first}.`,
      // The destination comes up before the request is whole.
      needs: [files, `to ${first}`],
      ...at(8_000),
    },
    {
      type: "correction",
      label: "move.correction",
      text: `Sorry, Kate, I got that wrong. In the ${folder} folder, please move ${files} from ${source} to ${destination}, not to ${first}, and leave everything else there alone.`,
      needs: [files, destination],
      ...at(3_000),
      quietMs: QUIET_MS,
      interrupts: true,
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
      // Checks first, as for the first move.
      text: `One more. In the ${folder} folder, please check when ${stopFile} in ${source} was last changed and whether ${stopDestination} already has a file with that name. If not, move it to ${stopDestination}.`,
      needs: [stopFile, `to ${stopDestination}`],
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
      interrupts: true,
    },
    ...leaving,
  ];
}

export function partnerCues(scene: Fixture["scene"], play: Fixture["play"] = "desk") {
  const steps = play === "video" ? videoScript(scene) : deskScript(scene);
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
  let utteranceAt = 0;
  let work: PartnerWork | undefined;
  /** A sentence heard during a status line that has not proved to be the question. */
  let sentence: PartnerSpeech[] = [];
  let finished = false;

  const newWait = () => {
    since = utterance = "";
    doneAt = undefined;
  };

  /** Whether the last request's work is under way, or null if nothing is known of it. */
  const underway = () =>
    work ? work.actingSinceMs !== null && work.actingSinceMs >= requestAt : null;

  const dispatchAt = () => {
    const started = work?.dispatchedAtMs;
    return started !== undefined && started >= requestAt ? started : undefined;
  };

  const open = (waitEndedBy: PartnerLineReceipt["waitEndedBy"]) => {
    const { type, label, text, interrupts } = steps[next++]!;
    const line: PartnerLineReceipt = {
      type,
      label,
      text,
      attempt: 0,
      promptedAtMs: [],
      firstWordAtMs: null,
      spokenAtMs: null,
      heard: "",
      complete: false,
      waitEndedBy,
      ...(interrupts ? { interrupted: null } : {}),
    };
    lines.push(line);
    speaking = true;
    return line;
  };

  /**
   * Takes the next request as made if the caller says all of it unasked. Giving the line as well
   * would have the caller repeat a request that Kate may already be working on.
   */
  const hearEarly = (atMs: number) => {
    const step = steps[next];
    if (speaking || step?.type !== "request" || !has(utterance, step.text)) return false;
    const line = open("caller");
    line.heard = utterance;
    line.firstWordAtMs = utteranceAt;
    spoken(line, atMs, true);
    return true;
  };

  /** Follows what the caller says without a line, which may be the request again. */
  const hearAside = (atMs: number) => {
    if (hearEarly(atMs)) return;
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
    if (!utterance) utteranceAt = atMs;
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
    if (line.interrupted !== undefined && line.spokenAtMs === null)
      line.interrupted = line.interrupted !== false && underway();
    line.heard += text;
    line.firstWordAtMs ??= atMs;
    if (line.type === "status") hearAside(atMs);
    if (line.spokenAtMs !== null) return;
    const complete = steps[next - 1]!.needs.every((need) => has(line.heard, need));
    // A garbled name does not count, but the line is over once its last sentence is. Waiting
    // longer for the name would miss the work that the next line is there to interrupt.
    const over =
      line.type === "request" && has(line.heard, line.text.split(/(?<=[.?!])\s+/u).at(-1)!);
    if (complete || over) spoken(line, atMs, complete);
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
    if (step.interrupts && doneAt === undefined && underway() === false) {
      const dueMs = dispatchAt() ?? settledAt + UNSTARTED_MS;
      return { planned: dueMs, dueMs };
    }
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
     * Without `workNow`, the correction and the stop go out on time alone.
     */
    advance(
      elapsedMs: number,
      speech: PartnerSpeech[] = [],
      workNow?: PartnerWork,
    ): PartnerPrompt | undefined {
      work = workNow;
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
      if (doneAt !== undefined) return prompt(open("caller"), elapsedMs);
      if (step.interrupts && underway()) return prompt(open("work"), elapsedMs);
      if (step.interrupts && dispatchAt() !== undefined) return prompt(open("dispatch"), elapsedMs);
      return prompt(open("clock"), elapsedMs);
    },
    get finished() {
      return finished;
    },
    /** The next line has to catch work that may last only a second or two, so poll often. */
    get awaitsWork() {
      return !speaking && steps[next]?.interrupts === true;
    },
    /** Whether the line that holds this cue has had its turn. */
    given: (cue: string) => lines.some(({ text }) => has(text, cue)),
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

type TraceEvent = { atMs: number; kind: string; id?: string; status?: string };

/**
 * Reads the pacer's `work` from the desktop trace so far. A request that has only been taken, or has
 * only looked at the screen, is dispatched but not acting yet. A request held while someone speaks
 * still is.
 */
export function partnerWork(trace: TraceEvent[], joinedAtMs: number): PartnerWork {
  const request = trace.findLast(({ kind, status }) => kind === "request" && status === "start");
  const events = trace.filter(({ id }) => request?.id !== undefined && id === request.id);
  const over = events.some(
    ({ kind, status }) =>
      kind === "cancellation" ||
      (kind === "delivery" && status === "final") ||
      (kind === "failure" && status === "failed"),
  );
  if (over) return { actingSinceMs: null };
  const action = events.find(({ kind, status }) => kind === "action" && status === "start");
  return {
    actingSinceMs: action ? action.atMs - joinedAtMs : null,
    ...(request && { dispatchedAtMs: request.atMs - joinedAtMs }),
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
