// Match direct signoffs, including greetings exchanged after a short thank-you.
const signoff =
  /^(?:good\s?bye|bye(?: bye)?(?: for now)?|(?:i ll )?(?:(?:speak to|talk to|see|catch) (?:you|ya) (?:soon|later)|see (?:ya|you))|that (?:s|is) (?:it|all) for now|that will be all for now|i (?:have|need) to go|i ve got to go|gotta go)\b/u;
const courtesy =
  /^(?:okay|ok|all right|alright|well|yeah|yes|uh|um|oh|kate|babe|please|(?:thanks|thank you)(?: again| so much| a lot| for (?:the|your) help)?|take care|have a (?:good|great|nice) (?:day|night))\b/u;
const decline = /^(?:nope|nah|no|i m good)\b/u;
const completion =
  /^(?:nothing else|that (?:s|is) (?:all|it)|i (?:don t|do not) need anything else)\b/u;
const goodbyeInReply =
  /\b(?:good[ -]?bye|bye|talk (?:to )?you (?:soon|later)|(?:see|catch) (?:you|ya)(?: later| soon)?|take care|have a (?:good|great|nice) (?:day|night|walk))\b/iu;
const quotedSpeech =
  /["“”:\n]|\b(?:say|saying|said|tell|quote|text|write|send|translate|dictate|dictating|message)\b/iu;
const sentenceEnded = /[.!?]\s*$/u;
const hangupRequest =
  /^(?:(?:okay|ok|kate|please)[\s,!.]+)*(?:(?:can|could|would) you (?:please )?)?(?:hang up(?: (?:this|the) call)?|end (?:this|the) call)(?:[, ]+(?:please|thanks|thank you|kate))*[.!?\s]*$/iu;

/** A standalone request to end this call is handled by the media client. */
export function isSpokenHangupRequest(text: string): boolean {
  return hangupRequest.test(text.trim());
}

type ClosingKind = "hangup" | "signoff" | "completion" | "courtesy";

function closingKind(text: string, afterWrapUp = false): ClosingKind | undefined {
  if (isSpokenHangupRequest(text)) return "hangup";
  if (text.includes("?")) return;
  const whole = closingPhrases(text, afterWrapUp);
  if (whole) return whole;
  // Live transcripts can include a remark before the trailing “Thanks. Bye.”
  // Keep quoted or dictated speech together, even when it spans several sentences.
  const thanks = /[.!]\s+(?=(?:(?:uh|um)[, ]+)?thank(?:s| you)\b)/iu.exec(text);
  if (thanks && !quotedSpeech.test(text))
    return closingPhrases(text.slice(thanks.index + thanks[0].length), false);
}

function closingPhrases(text: string, afterWrapUp: boolean): ClosingKind | undefined {
  let rest = text
    .toLowerCase()
    .replace(/\[(?:chuckles?|laughs?|laughter|sighs?)\s*(?:\]|$)/gu, " ")
    .replace(/\b[a-z][-–]\s+/gu, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\b(that s|that is) \1\b/gu, "$1");
  if (!afterWrapUp) rest = rest.replace(/^(?:nope|nah|no)\b\s*/u, "");
  if (!rest) return;
  let kind: ClosingKind = "courtesy";
  while (rest) {
    const closing = signoff.exec(rest) ?? (afterWrapUp ? decline.exec(rest) : null);
    const done = completion.exec(rest);
    const phrase = closing ?? done ?? courtesy.exec(rest);
    if (!phrase) return;
    if (closing || (done && afterWrapUp)) kind = "signoff";
    else if (done && kind === "courtesy") kind = "completion";
    rest = rest.slice(phrase[0].length).trimStart();
  }
  return kind;
}

/** One instance per live media connection. A new caller turn can interrupt a pending goodbye. */
export class SpokenFarewell {
  #caller = "";
  #reply = "";
  #unconfirmedReply = "";
  #turnPhase: "open" | "settling" | "awaiting-release" | "awaiting-caller" | "released" = "open";
  #replyEndMs?: number;
  #lastInput = 0;
  #lastOutput = 0;
  #lastAudible = 0;
  #closed = false;
  #closing?: ClosingKind;
  #answeredWrapUp = false;
  #returningGoodbye = false;
  #timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly endCall: () => void,
    private readonly isPlaybackActive: () => boolean = () => false,
  ) {}

  get pending() {
    return (
      this.#closing === "hangup" ||
      this.#closing === "signoff" ||
      (this.#closing === "completion" && this.#hasGoodbyeReply() && !quotedSpeech.test(this.#reply))
    );
  }

  completeTurn() {
    this.#unconfirmedReply = "";
    if (this.#turnPhase === "awaiting-caller") return;
    this.#turnPhase = this.#reply ? "released" : "open";
  }

  completeOutput() {
    if (this.#turnPhase === "open") this.#turnPhase = "settling";
  }

  resumeOutput() {
    const reply = this.#unconfirmedReply;
    this.#unconfirmedReply = "";
    if (this.#turnPhase === "awaiting-release") this.#turnPhase = "open";
    else if (this.#canStartDuringSettle()) {
      this.#startTurn();
      this.#turnPhase = "awaiting-caller";
    } else return;
    if (reply) this.hear("assistant", reply);
  }

  /** GPT-Live supplies the caller's audio start or the assistant's audio end, in session time. */
  hear(role: "user" | "assistant", delta: string, audioTimeMs?: unknown) {
    if (this.#closed || !delta) return;
    const now = Date.now();
    if (role === "user") {
      // The transcript streams overlap. A word delivered after the reply may have been
      // spoken before it. Use Gemini's settled turn or GPT-Live's audio order when available.
      const hasWords = /[\p{L}\p{N}]/u.test(delta);
      const followsReply =
        typeof audioTimeMs === "number" &&
        this.#replyEndMs !== undefined &&
        audioTimeMs >= this.#replyEndMs &&
        sentenceEnded.test(this.#caller) &&
        sentenceEnded.test(this.#reply);
      // Gemini holds a completed turn briefly for late transcripts. Keep a new
      // caller utterance, but only the next turn can supply its reciprocal goodbye.
      const duringSettle = this.#canStartDuringSettle();
      if (this.#turnPhase === "awaiting-caller") {
        if (hasWords) this.#turnPhase = "open";
      } else if (
        hasWords &&
        this.#reply &&
        (this.#turnPhase === "released" ||
          duringSettle ||
          followsReply ||
          now - this.#lastInput > 1600)
      ) {
        this.#startTurn(duringSettle);
      }
      if (hasWords) this.#lastInput = now;
      // Keep the beginning rather than the tail: a long quotation is still a quotation.
      this.#caller = (this.#caller + delta).slice(0, 513);
      this.#closing =
        this.#caller.length <= 512 ? closingKind(this.#caller, this.#answeredWrapUp) : undefined;
    } else {
      // Transcripts can lead their audio. Keep these fragments provisional until
      // new model audio arrives; releasing the old turn alone discards them.
      if (this.#turnPhase === "awaiting-release" || this.#canStartDuringSettle()) {
        this.#unconfirmedReply = (this.#unconfirmedReply + delta).slice(-512);
        return;
      }
      if (!this.#caller && this.#turnPhase !== "awaiting-caller") return;
      this.#lastOutput = now;
      this.#reply = (this.#reply + delta).slice(-512);
      if (typeof audioTimeMs === "number") this.#replyEndMs = audioTimeMs;
    }

    clearTimeout(this.#timer);
    if (this.#closing === "hangup" || (this.pending && this.#hasGoodbyeReply()))
      this.#finishWhenQuiet();
  }

  #hasGoodbyeReply() {
    if (!this.#reply.trim()) return this.#returningGoodbye && this.#closing === "signoff";
    return goodbyeInReply.test(this.#reply) && !this.#reply.includes("?");
  }

  #canStartDuringSettle() {
    return (
      this.#turnPhase === "settling" &&
      !this.pending &&
      sentenceEnded.test(this.#caller) &&
      sentenceEnded.test(this.#reply) &&
      !quotedSpeech.test(this.#caller) &&
      !(closingKind(this.#caller) === "courtesy" && this.#hasGoodbyeReply())
    );
  }

  #startTurn(awaitingRelease = false) {
    const wrapUp = /\banything else\b[^?.!]{0,75}\?\s*$/iu.test(this.#reply);
    const reply = this.#unconfirmedReply;
    // A caller may answer our goodbye with one more "Bye" before playback drains.
    // Only another complete signoff may use the previous turn's reply.
    const returningGoodbye = this.pending && this.#hasGoodbyeReply();
    this.reset();
    this.#returningGoodbye = returningGoodbye;
    if (awaitingRelease) {
      this.#turnPhase = "awaiting-release";
      this.#unconfirmedReply = reply;
    }
    this.#answeredWrapUp = wrapUp;
  }

  #finishWhenQuiet() {
    if (this.#closed || !this.pending) return;
    const now = Date.now();
    if (this.isPlaybackActive()) this.#lastAudible = now;
    if (now - Math.max(this.#lastOutput, this.#lastInput) < 1600 || now - this.#lastAudible < 500) {
      this.#timer = setTimeout(() => this.#finishWhenQuiet(), 100);
      return;
    }
    this.close();
    this.endCall();
  }

  reset() {
    clearTimeout(this.#timer);
    this.#caller = "";
    this.#reply = "";
    this.#unconfirmedReply = "";
    this.#turnPhase = "open";
    this.#replyEndMs = undefined;
    this.#lastAudible = 0;
    this.#closing = undefined;
    this.#answeredWrapUp = false;
    this.#returningGoodbye = false;
  }

  close() {
    this.reset();
    this.#closed = true;
  }
}
