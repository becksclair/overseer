/**
 * Directs the simulated caller through a clip. The caller is a real voice session that cannot see
 * the video, so the runner, which knows the clip's clock, tells it when to ask each question.
 *
 * Every time here is in milliseconds on the clip's clock. A question has a window rather than a
 * second, because both sides talk over each other. Answers are scored against what was true when
 * the caller actually asked, so receipts keep when its first and last words were said.
 *
 * The caller is given a question's words and nothing else: this takes only `id`, `text` and
 * `askWindow`, so the answer key cannot reach it.
 *
 * Pure: no timers and no I/O. The runner polls `advance`, sends `cueEvent` on the caller's own
 * data channel and keeps `receipts()`.
 */
import type { ClipQuestion } from "../../packages/camera-vision/src/questions.ts";
import { endsSentence, type PartnerSpeech } from "../desktop-partner-cues.ts";
import {
  assessmentForm,
  readAssessment,
  type AssessmentForm,
  type CheckStatus,
} from "../transcript-assessment.ts";

export type ScriptQuestion = Pick<ClipQuestion, "id" | "text" | "askWindow">;
export type ClipWindow = ScriptQuestion["askWindow"];
/** Small talk to start between questions. `direction` must not describe what the video shows. */
export type ChatBeat = { id: string; window: ClipWindow; direction: string };

export type CuePrompt = {
  type: "question" | "chat";
  id: string;
  /** The question, or the small-talk direction. */
  text: string;
  /** 2 when the caller did not say it the first time. */
  attempt: number;
};

/**
 * The note that gives the caller a cue, as `scenes/kitchen-joe.md` describes it. It carries the
 * question or the direction and nothing else from the clip.
 */
export function cueNote({ type, text }: CuePrompt): string {
  return type === "question"
    ? `[note] Ask Kate now, in your own words, once: "${text}"`
    : `[note] Chat with Kate now, in your own words: ${text}`;
}

/**
 * The event that gives the caller a cue. Send it only on the caller's own data channel.
 *
 * Of the channels `cue-probe.ts` tried, instructions was chosen: in quiet the question began 1.1
 * to 2.5 s after the cue (six of six), in his own words and never reading the note aloud. When the
 * other side had about 7 s left to say, he let them finish and asked after 10 to 14 s, so give a
 * question a window of at least 20 s.
 */
export function cueEvent(prompt: CuePrompt) {
  return {
    type: "session.instructions.append",
    event_id: `partner_${prompt.id}_${prompt.attempt}`,
    delegation_id: null,
    content: cueNote(prompt),
  };
}

export type Heard = { firstWordAtMs: number; lastWordAtMs: number; text: string };

export type CueReceipt = {
  type: CuePrompt["type"];
  id: string;
  text: string;
  window: ClipWindow;
  /**
   * `spoken`: the caller began a sentence after the cue, inside its window, so it is filed under
   * the cue by timing alone. Whether that sentence was the question is for an independent assessor
   * (`cueAssessment`). `missed`: the window closed with nothing said. `waiting` and `prompted` are
   * only seen while the script is running.
   */
  status: "waiting" | "prompted" | "spoken" | "missed";
  /** Why it is missed. */
  reason?: "never-prompted" | "not-said" | "call-ended";
  promptedAtMs: number[];
  firstWordAtMs: number | null;
  lastWordAtMs: number | null;
  /** The words heard for it, which may paraphrase the question. */
  heard: string;
};

export type ScriptReceipts = {
  cues: CueReceipt[];
  /** What the caller said outside any cue. */
  unprompted: Heard[];
  finished: boolean;
};

export type ScriptTiming = {
  /** Time after a question's last word before the next cue, so it can be answered. */
  answerMs: number;
  /** Time after small talk before the next cue. */
  chatMs: number;
  /** Quiet from the caller before it is given a cue, unless the window is running out. */
  quietMs: number;
  /**
   * A cue still unspoken after this long is given once more. He waits for the other side to finish,
   * up to 12 s in the probe, and a repeat sent meanwhile could make him ask twice.
   */
  repeatMs: number;
  /** How long a cue takes to be said. None is given with less than this left in its window. */
  leadMs: number;
  /** How long after a window closes a question begun inside it may take to finish. */
  lagMs: number;
};

export const DEFAULT_TIMING: ScriptTiming = {
  answerMs: 8_000,
  chatMs: 4_000,
  quietMs: 800,
  repeatMs: 12_000,
  leadMs: 3_000,
  lagMs: 3_000,
};

/** A sentence with no closing mark ends after this much silence. */
export const SENTENCE_GAP_MS = 2_500;

/** One transcript delta can finish a sentence and begin the next. */
export const sentenceParts = (delta: string) =>
  (delta.match(/[^.?!…]*[.?!…]+["'”’)]*|[^.?!…]+$/gu) ?? []).filter((part) => part.trim());

type Sentence = Heard & { closed: boolean; owner?: CueReceipt };

export function partnerScript(
  script: { questions: ScriptQuestion[]; beats?: ChatBeat[] },
  timing: Partial<ScriptTiming> = {},
) {
  const times = { ...DEFAULT_TIMING, ...timing };
  const receipt = (
    type: CueReceipt["type"],
    id: string,
    text: string,
    window: ClipWindow,
  ): CueReceipt => ({
    type,
    id,
    text,
    window: { fromMs: window.fromMs, toMs: window.toMs },
    status: "waiting",
    promptedAtMs: [],
    firstWordAtMs: null,
    lastWordAtMs: null,
    heard: "",
  });
  const cues = [
    ...script.questions.map((q) => receipt("question", q.id, q.text, q.askWindow)),
    ...(script.beats ?? []).map((b) => receipt("chat", b.id, b.direction, b.window)),
  ].toSorted((a, b) => a.window.fromMs - b.window.fromMs);
  if (new Set(cues.map((cue) => cue.id)).size !== cues.length) throw new Error("Cue ids repeat");

  const sentences: Sentence[] = [];
  let outstanding: CueReceipt | undefined;
  let lastSpeechAt = Number.NEGATIVE_INFINITY;
  /** The earliest the next cue may go out. */
  let freeAt = Number.NEGATIVE_INFINITY;

  const open = () => sentences.at(-1)?.closed === false && sentences.at(-1);

  const attach = (cue: CueReceipt, said: Heard) => {
    cue.status = "spoken";
    cue.firstWordAtMs = said.firstWordAtMs;
    cue.lastWordAtMs = said.lastWordAtMs;
    cue.heard = said.text.trim();
  };

  /**
   * Files the sentence being spoken under the outstanding cue by timing alone: the first sentence
   * begun after the cue and inside its window. What it says is never read here.
   */
  const judge = (said: Sentence) => {
    const owner = said.owner;
    if (owner) {
      owner.lastWordAtMs = said.lastWordAtMs;
      owner.heard = said.text.trim();
      freeAt = Math.max(
        freeAt,
        said.lastWordAtMs + (owner.type === "chat" ? times.chatMs : times.answerMs),
      );
      return;
    }
    const cue = outstanding;
    // Begun after the window closed, so it is late whatever it says.
    if (cue && said.firstWordAtMs > cue.window.toMs) {
      giveUp(cue, said.lastWordAtMs, "not-said");
      return;
    }
    if (cue && said.firstWordAtMs >= cue.promptedAtMs[0]!) {
      said.owner = cue;
      attach(cue, said);
      outstanding = undefined;
      freeAt = said.lastWordAtMs + (cue.type === "chat" ? times.chatMs : times.answerMs);
    }
  };

  const close = () => {
    const said = open();
    if (!said) return;
    said.closed = true;
  };

  const hear = (piece: PartnerSpeech) => {
    for (const text of sentenceParts(piece.text)) {
      const current = open();
      if (current && piece.atMs - current.lastWordAtMs >= SENTENCE_GAP_MS) close();
      const said = open() || {
        firstWordAtMs: piece.atMs,
        lastWordAtMs: piece.atMs,
        text: "",
        closed: false,
      };
      if (!said.text) sentences.push(said);
      said.text += text;
      said.lastWordAtMs = Math.max(said.lastWordAtMs, piece.atMs);
      lastSpeechAt = Math.max(lastSpeechAt, piece.atMs);
      judge(said);
      if (endsSentence(text)) close();
    }
  };

  const miss = (cue: CueReceipt, reason: NonNullable<CueReceipt["reason"]>) => {
    cue.status = "missed";
    cue.reason = reason;
  };

  /** Ends the outstanding cue with nothing said for it. */
  const giveUp = (cue: CueReceipt, nowMs: number, reason: "not-said" | "call-ended") => {
    miss(cue, reason);
    outstanding = undefined;
    freeAt = Math.max(freeAt, nowMs);
  };

  const prompt = (cue: CueReceipt, nowMs: number): CuePrompt => {
    cue.status = "prompted";
    cue.promptedAtMs.push(nowMs);
    outstanding = cue;
    return { type: cue.type, id: cue.id, text: cue.text, attempt: cue.promptedAtMs.length };
  };

  /** Gives the outstanding cue again, or ends it. */
  const follow = (cue: CueReceipt, nowMs: number): CuePrompt | undefined => {
    if (nowMs > cue.window.toMs + times.lagMs) {
      giveUp(cue, nowMs, "not-said");
      return undefined;
    }
    const quiet = nowMs - Math.max(cue.promptedAtMs.at(-1)!, lastSpeechAt);
    if (quiet < times.repeatMs) return undefined;
    if (cue.promptedAtMs.length === 1 && nowMs + times.leadMs <= cue.window.toMs)
      return prompt(cue, nowMs);
    return undefined;
  };

  const choose = (nowMs: number): CueReceipt | undefined => {
    if (nowMs < freeAt) return undefined;
    const due = cues.filter((cue) => {
      const length = cue.window.toMs - cue.window.fromMs;
      const lead = Math.min(times.leadMs, length / 2);
      return (
        cue.status === "waiting" && nowMs >= cue.window.fromMs && nowMs <= cue.window.toMs - lead
      );
    });
    const urgency = (a: CueReceipt, b: CueReceipt) => a.window.toMs - b.window.toMs;
    let next = due.filter((cue) => cue.type === "question").toSorted(urgency)[0];
    // Small talk must not be in the way when a question's window opens.
    const questionSoon = cues.some(
      (cue) =>
        cue.type === "question" &&
        cue.status === "waiting" &&
        cue.window.fromMs <= nowMs + times.chatMs + times.leadMs,
    );
    if (!next && !questionSoon)
      next = due.filter((cue) => cue.type === "chat").toSorted(urgency)[0];
    if (!next) return undefined;
    const spare = next.window.toMs - nowMs - times.leadMs;
    return nowMs - lastSpeechAt >= times.quietMs || spare < times.quietMs ? next : undefined;
  };

  const finished = () => cues.every((cue) => cue.status !== "waiting" && cue.status !== "prompted");

  return {
    /**
     * Call on every poll with the clip time and what the caller has said since the last call. Send
     * a returned cue at once.
     *
     * `speech` is the caller's own output transcript, each piece stamped with the clip time at which
     * it arrived, which in the probe was within 0.6 s of its audio. Do not derive the time from
     * `start_ms`: its offset differed by seconds between sessions.
     */
    advance(nowMs: number, speech: PartnerSpeech[] = []): CuePrompt | undefined {
      for (const piece of speech) hear(piece);
      const current = open();
      if (current && nowMs - current.lastWordAtMs >= SENTENCE_GAP_MS) close();
      const again = outstanding && follow(outstanding, nowMs);
      for (const cue of cues)
        if (cue.status === "waiting" && nowMs > cue.window.toMs + times.lagMs)
          miss(cue, "never-prompted");
      if (again || outstanding) return again;
      const next = choose(nowMs);
      return next && prompt(next, nowMs);
    },
    /** Call once when the clip or the call ends, so no cue is left without an outcome. */
    finish(nowMs: number): void {
      close();
      if (outstanding) giveUp(outstanding, nowMs, "call-ended");
      for (const cue of cues) if (cue.status === "waiting") miss(cue, "call-ended");
    },
    get finished() {
      return finished();
    },
    receipts(): ScriptReceipts {
      return structuredClone({
        cues,
        unprompted: sentences
          .filter((said) => !said.owner)
          .map(({ firstWordAtMs, lastWordAtMs, text }) => ({
            firstWordAtMs,
            lastWordAtMs,
            text: text.trim(),
          })),
        finished: finished(),
      });
    },
  };
}

export type CueVerdict = { id: string; status: CheckStatus; detail: string };

/**
 * Asks an independent assessor, for each question cue the caller spoke after, whether those words
 * were that question in any phrasing. Until the form is filled, every cue is unverified; a cue
 * nobody spoke for is missing, never asked.
 */
export function cueAssessment(
  receipts: ScriptReceipts,
  assessment?: unknown,
): { form: AssessmentForm; verdicts: CueVerdict[] } {
  const spoken = receipts.cues.filter((cue) => cue.type === "question" && cue.status === "spoken");
  const lines = [
    ...spoken.map((cue) => ({ atMs: cue.firstWordAtMs!, text: cue.heard, cue })),
    ...receipts.unprompted.map((heard) => ({
      atMs: heard.firstWordAtMs,
      text: heard.text,
      cue: undefined,
    })),
  ].toSorted((a, b) => a.atMs - b.atMs);
  const questions = spoken.map((cue) => {
    const line = lines.findIndex((entry) => entry.cue === cue) + 1;
    return {
      id: `asked_${cue.id}`,
      question: `Was line ${line} the caller asking this question, in any words: "${cue.text}"?`,
      expect: "yes" as const,
    };
  });
  const input = {
    situation:
      "A caller on a voice call with Kate was told, line by line, which questions to ask about a video Kate could see. Each line is a sentence the caller said; line numbers count from 1.",
    transcript: lines.map((entry, index) => ({
      index: index + 1,
      atMs: entry.atMs,
      speaker: "Caller",
      text: entry.text,
    })),
    questions,
  };
  const read = readAssessment(assessment, input);
  return {
    form: assessmentForm(input),
    verdicts: receipts.cues
      .filter((cue) => cue.type === "question")
      .map((cue): CueVerdict => {
        if (cue.status !== "spoken")
          return { id: cue.id, status: "fail", detail: `Not asked (${cue.reason ?? cue.status})` };
        const { status, detail } = read(questions[spoken.indexOf(cue)]!);
        return { id: cue.id, status, detail };
      }),
  };
}
