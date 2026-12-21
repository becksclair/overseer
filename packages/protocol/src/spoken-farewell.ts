import { defineLocaleCatalog, forLocale, type VoiceLocale } from "./locale.ts";

export type SpokenFarewellOptions = {
  locale?: VoiceLocale;
  assistantName?: string;
};

type CompiledFarewellPatterns = {
  signoff: RegExp;
  courtesy: RegExp;
  decline: RegExp;
  completion: RegExp;
  hangupRequest: RegExp;
};

type FarewellLocalePack = {
  normalize: (text: string) => string;
  cleanForPhrases: (text: string) => string;
  hangupText: (text: string) => string;
  leadingDecline: RegExp;
  hasQuestion: (text: string) => boolean;
  rejectQuotedSpeech: boolean;
  quotedSpeech: (text: string) => boolean;
  clarification: RegExp;
  affirmative: RegExp;
  goodbyeInReply: (text: string) => boolean;
  wrapUp: (reply: string) => boolean;
  trailingThanks: RegExp;
  compile: (escapedAssistant: string) => CompiledFarewellPatterns;
};

type FarewellRules = {
  pack: FarewellLocalePack;
  patterns: CompiledFarewellPatterns;
};

const DEFAULT_ASSISTANT_NAME = "Kate";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeSpanish(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
}

function stripSoundCues(text: string): string {
  return text.replace(
    /\[(?:risas?|suspiros?|bostezos?|carcajadas?|chuckles?|laughs?|laughter|sighs?)\s*(?:\]|$)/gu,
    " ",
  );
}

const farewellLocalePacks = defineLocaleCatalog<FarewellLocalePack>({
  en: {
    normalize: (text) => text.toLowerCase(),
    cleanForPhrases: (text) =>
      stripSoundCues(text.toLowerCase())
        .replace(/\b[a-z][-–]\s+/gu, " ")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim()
        .replace(/\b(that s|that is) \1\b/gu, "$1"),
    hangupText: (text) => text.trim(),
    leadingDecline: /^(?:nope|nah|no)\b\s*/u,
    hasQuestion: (text) => text.includes("?"),
    rejectQuotedSpeech: false,
    quotedSpeech: (text) =>
      /["“”:\n]|\b(?:say|saying|said|tell|quote|text|write|send|translate|dictate|dictating|message)\b/iu.test(
        text,
      ),
    clarification:
      /\b(?:heading (?:off|out)|signing off|say(?:ing)? (?:good ?night|bye|goodbye)|want (?:me )?to (?:hang up|end the call)|ready to (?:go|hang up))\b/u,
    affirmative: /^(?:yes|yeah|yep|yup|uh huh)(?: please)?$/u,
    goodbyeInReply: (text) =>
      /(?:^(?:good[ -]?)?night\b|\b(?:good[ -]?bye|bye|talk (?:to )?you (?:soon|later)|(?:see|catch) (?:you|ya)(?: later| soon)?|take care|have a (?:good|great|nice) (?:day|night|walk))\b)/iu.test(
        text,
      ),
    wrapUp: (reply) => /\banything else\b[^?.!]{0,75}\?\s*$/iu.test(reply),
    trailingThanks: /[.!]\s+(?=(?:(?:uh|um)[, ]+)?thank(?:s| you)\b)/iu,
    compile: (assistant) => ({
      signoff:
        /^(?:night|good\s?night|good\s?bye|bye(?: bye)?(?: for now)?|(?:i ll )?(?:(?:speak to|talk to|see|catch) (?:you|ya) (?:soon|later)|see (?:ya|you))|that (?:s|is) (?:it|all) for now|that will be all for now|i (?:have|need) to go|i ve got to go|gotta go)\b/u,
      courtesy: new RegExp(
        `^(?:okay|ok|all right|alright|well|yeah|yes|uh|um|oh|${assistant}|babe|please|(?:thanks|thank you)(?: again| so much| a lot| for (?:the|your) help)?|take care|have a (?:good|great|nice) (?:day|night))\\b`,
        "u",
      ),
      decline: /^(?:nope|nah|no|i m good)\b/u,
      completion:
        /^(?:nothing else|that (?:s|is) (?:all|it)|i (?:don t|do not) need anything else)\b/u,
      hangupRequest: new RegExp(
        `^(?:(?:okay|ok|alright|all right|yeah|well|hey|so|${assistant}|please)[\\s,!.]+)*(?:(?:can|could|would) you (?:please )?|you can (?:please )?|go ahead and )?(?:hang up(?: (?:this|the)(?: voice| phone)? call| the phone)?|end (?:this|the)(?: voice)? call)(?:[, ]+(?:now|for me|please|thanks|thank you|${assistant}))*[.!?\\s]*$`,
        "iu",
      ),
    }),
  },
  "es-ES": {
    normalize: normalizeSpanish,
    cleanForPhrases: (text) =>
      stripSoundCues(normalizeSpanish(text))
        .replace(/\b[a-z][-–]\s+/gu, " ")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim(),
    hangupText: (text) =>
      stripSoundCues(normalizeSpanish(text))
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim(),
    leadingDecline: /^(?:no|que va)\b\s*/u,
    hasQuestion: (text) => /[?¿]/u.test(text),
    rejectQuotedSpeech: true,
    quotedSpeech: (text) =>
      /["“”«»:\n]/u.test(text) ||
      /\b(?:di|dile|decir|diciendo|dijo|cita|escribe|manda|envia|traduce|dicta|dictando|mensaje)\b/u.test(
        normalizeSpanish(text),
      ),
    clarification:
      /\b(?:te vas|te despides|estas despidiendote|quieres (?:que cuelgue|colgar|terminar la llamada)|colgamos)\b/u,
    affirmative: /^(?:si|vale|claro)(?: por favor)?$/u,
    goodbyeInReply: (text) =>
      /\b(?:adios|hasta (?:luego|pronto|manana)|nos vemos(?: pronto| luego)?|hablamos(?: pronto| luego)?|chao|chau|cuidate|que tengas (?:un buen dia|una buena noche|buen paseo)|que descanses|un beso)\b/u.test(
        normalizeSpanish(text),
      ),
    wrapUp: (reply) =>
      /\b(?:algo mas|necesitas algo mas|alguna cosa mas)\b[^?.!]{0,75}\?\s*$/u.test(
        normalizeSpanish(reply),
      ),
    trailingThanks:
      /[.!]\s+¡?(?=(?:(?:eh|um)[, ]+)?(?:(?:muchas|much[ií]simas|mil)\s+)?gracias\b)/iu,
    compile: (assistant) => ({
      signoff:
        /^(?:adios|hasta (?:luego|pronto|manana)|nos vemos(?: pronto| luego)?|hablamos(?: pronto| luego)?|chao|chau|me tengo que ir|me voy ya|eso (?:es|seria) todo por ahora|ya esta por ahora|(?:venga|bueno|vale) (?:adios|hasta luego|chao|buenas noches))\b/u,
      courtesy: new RegExp(
        `^(?:vale|bueno|venga|buenas noches|eso es|genial|perfecto|estupendo|fenomenal|de acuerdo|okay|ok|si|oye|eh|uh|um|ah|oh|por favor|(?:muchas |muchisimas |mil )?gracias(?: otra vez| de nuevo| por todo| por la ayuda| por tu ayuda)?|cuidate|que tengas (?:un buen dia|una buena noche|buen dia|buena noche)|que descanses|un besito|besitos?|un beso|besos|un abrazo|carino|guapa|tia|${assistant})\\b`,
        "u",
      ),
      decline: /^(?:no hace falta|que va|estoy bien|asi esta bien|no|nada)\b/u,
      completion:
        /^(?:nada mas|eso es todo|ya esta|no necesito nada mas|con eso me vale|con eso vale|ya estaria)\b/u,
      hangupRequest: new RegExp(
        `^(?:(?:vale|bueno|venga|okay|ok|oye|eh|pero|por favor|porfa|${assistant}) +)*(?:(?:puedes|podrias) +)?(?:(?:colgar|cuelga)(?: +(?:la llamada|esta llamada))?|(?:terminar|termina|corta|cortar|cierra|cerrar) +(?:la llamada|esta llamada))(?: +(?:pero +(?:cuelga|colgar)|ya|ahora|por favor|porfa|gracias|mujer|tia|carino|guapa|${assistant}))*$`,
        "u",
      ),
    }),
  },
});

function createFarewellRules(options?: SpokenFarewellOptions): FarewellRules {
  const pack = forLocale(farewellLocalePacks, options?.locale);
  const assistantName = options?.assistantName ?? DEFAULT_ASSISTANT_NAME;
  const normalizedName =
    pack.normalize(assistantName).trim() || pack.normalize(DEFAULT_ASSISTANT_NAME);
  return { pack, patterns: pack.compile(escapeRegExp(normalizedName)) };
}

function matchesHangupRequest(text: string, rules: FarewellRules): boolean {
  return rules.patterns.hangupRequest.test(rules.pack.hangupText(text));
}

/** A standalone request to end this call is handled by the media client. */
export function isSpokenHangupRequest(text: string, options?: SpokenFarewellOptions): boolean {
  return matchesHangupRequest(text, createFarewellRules(options));
}

/** A classifier can resolve a longer command, but a farewell alone never qualifies. */
export function hasHangupCommand(text: string, options?: SpokenFarewellOptions): boolean {
  const rules = createFarewellRules(options);
  if (rules.pack.quotedSpeech(text)) return false;
  const normalized =
    options?.locale === "es-ES"
      ? text
      : text.replace(/\b(?:drop|disconnect|close) (?=(?:this|the) (?:voice )?call\b)/giu, "end ");
  if (matchesHangupRequest(normalized, rules)) return true;
  for (const boundary of normalized.matchAll(/[,!.]\s+/gu)) {
    if (matchesHangupRequest(normalized.slice(boundary.index + boundary[0].length), rules))
      return true;
  }
  return false;
}

type ClosingKind = "hangup" | "signoff" | "completion" | "courtesy";

const sentenceEnded = /[.!?]\s*$/u;

function closingKind(
  text: string,
  afterWrapUp: boolean,
  rules: FarewellRules,
): ClosingKind | undefined {
  if (matchesHangupRequest(text, rules)) return "hangup";
  if (rules.pack.hasQuestion(text)) return;
  if (rules.pack.rejectQuotedSpeech && rules.pack.quotedSpeech(text)) return;
  const whole = closingPhrases(text, afterWrapUp, rules);
  if (whole) return whole;
  // Live transcripts can include a remark before a trailing “Thanks. Bye.” or final signoff sentence.
  // Keep quoted or dictated speech together, even when it spans several sentences.
  if (!rules.pack.quotedSpeech(text)) {
    const thanks = rules.pack.trailingThanks.exec(text);
    if (thanks) return closingPhrases(text.slice(thanks.index + thanks[0].length), false, rules);
    for (const match of text.matchAll(/[,!.]\s+/gu)) {
      const tail = text.slice(match.index + match[0].length);
      if (closingPhrases(tail, false, rules) === "signoff") return "signoff";
    }
  }
}

function closingPhrases(
  text: string,
  afterWrapUp: boolean,
  rules: FarewellRules,
): ClosingKind | undefined {
  const { pack, patterns } = rules;
  let rest = pack.cleanForPhrases(text);
  if (!afterWrapUp) rest = rest.replace(pack.leadingDecline, "");
  if (!rest) return;
  let kind: ClosingKind = "courtesy";
  while (rest) {
    const closing = patterns.signoff.exec(rest);
    const done = patterns.completion.exec(rest);
    const declined = afterWrapUp ? patterns.decline.exec(rest) : null;
    const phrase = closing ?? done ?? declined ?? patterns.courtesy.exec(rest);
    if (!phrase) return;
    if (closing || ((done || declined) && afterWrapUp)) kind = "signoff";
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
  #confirming?: "goodbye" | "question";
  #timer?: ReturnType<typeof setTimeout>;
  #rules: FarewellRules;

  constructor(
    private readonly endCall: () => void,
    private readonly isPlaybackActive: () => boolean = () => false,
    private readonly options?: SpokenFarewellOptions,
  ) {
    this.#rules = createFarewellRules(options);
  }

  get pending() {
    return (
      this.#confirmed() ||
      this.#closing === "signoff" ||
      (this.#closing === "completion" &&
        this.#hasGoodbyeReply() &&
        !this.#rules.pack.quotedSpeech(this.#reply))
    );
  }

  speechStarted() {
    if (this.#confirmed()) this.reset();
  }

  completeTurn(hangupInput?: string) {
    this.#unconfirmedReply = "";
    if (this.#turnPhase === "awaiting-caller") return;
    // A late fragment can look like a new utterance after a spoken reply.
    // Use Gemini's assembled input, provided the caller hasn't been reset by an interruption.
    if (
      this.#caller &&
      hangupInput &&
      hangupInput.length <= 512 &&
      (hasHangupCommand(hangupInput, { ...this.options, locale: "en" }) ||
        hasHangupCommand(hangupInput, { ...this.options, locale: "es-ES" }))
    ) {
      this.#closing = "hangup";
      clearTimeout(this.#timer);
      this.#finishWhenQuiet();
    }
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
        audioTimeMs >= this.#replyEndMs;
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
          ((typeof audioTimeMs !== "number" || this.#replyEndMs === undefined) &&
            now - this.#lastInput > 1600))
      ) {
        this.#startTurn(duringSettle);
      }
      if (hasWords) this.#lastInput = now;
      // Keep the beginning rather than the tail: a long quotation is still a quotation.
      this.#caller = (this.#caller + delta).slice(0, 513);
      this.#closing =
        this.#caller.length <= 512
          ? closingKind(this.#caller, this.#answeredWrapUp, this.#rules)
          : undefined;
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
    if (this.#confirmed()) this.#finishWhenQuiet();
  }

  #confirmed() {
    if (this.#closing === "hangup") return true;
    const { pack } = this.#rules;
    if (
      !this.#confirming ||
      this.#caller.length > 512 ||
      pack.hasQuestion(this.#caller) ||
      pack.quotedSpeech(this.#caller)
    )
      return false;
    if (pack.hasQuestion(this.#reply)) return false;
    return (
      (this.#closing === "signoff" &&
        closingPhrases(this.#caller, false, this.#rules) === "signoff") ||
      (this.#confirming === "question" && pack.affirmative.test(pack.cleanForPhrases(this.#caller)))
    );
  }

  #hasGoodbyeReply() {
    return (
      this.#rules.pack.goodbyeInReply(this.#reply) && !this.#rules.pack.hasQuestion(this.#reply)
    );
  }

  #canStartDuringSettle() {
    return (
      this.#turnPhase === "settling" &&
      !this.pending &&
      sentenceEnded.test(this.#caller) &&
      sentenceEnded.test(this.#reply) &&
      !this.#rules.pack.quotedSpeech(this.#caller) &&
      !(
        closingKind(this.#caller, this.#answeredWrapUp, this.#rules) === "courtesy" &&
        this.#hasGoodbyeReply()
      )
    );
  }

  #startTurn(awaitingRelease = false) {
    const wrapUp = this.#rules.pack.wrapUp(this.#reply);
    const reply = this.#unconfirmedReply;
    const { pack } = this.#rules;
    const candidate = this.#closing === "signoff" || this.#closing === "completion";
    const goodbye = candidate && this.#hasGoodbyeReply() && !pack.quotedSpeech(this.#reply);
    const question =
      candidate &&
      pack.hasQuestion(this.#reply) &&
      pack.clarification.test(pack.cleanForPhrases(this.#reply));
    this.reset();
    if (goodbye || question) this.#confirming = question ? "question" : "goodbye";
    if (awaitingRelease) {
      this.#turnPhase = "awaiting-release";
      this.#unconfirmedReply = reply;
    }
    this.#answeredWrapUp = wrapUp;
  }

  #finishWhenQuiet() {
    if (this.#closed) return;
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
    this.#confirming = undefined;
  }

  close() {
    this.reset();
    this.#closed = true;
  }
}
