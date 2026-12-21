import { defineLocaleCatalog, forLocale, type VoiceLocale } from "./locale.ts";

export type SpokenFarewellOptions = {
  locale?: VoiceLocale;
  assistantName?: string;
};

type CompiledFarewellPatterns = {
  finalGoodbye: RegExp;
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
  departure: RegExp;
  clarification: RegExp;
  wordCheck: RegExp;
  returnedGoodbye: RegExp;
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

const farewellClause =
  /(?:^|[.!;,])\s*(?:take care|(?:see|catch) (?:you|ya)(?: later| soon| tomorrow)?)(?=$|[,!.…])/iu;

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
    departure:
      /^(?:(?:oh|well|okay|all right|alright|so) )*(?:i (?:m|am) (?:(?:so|really|super) )?(?:sleepy|tired|exhausted) )?(?:(?:i (?:m|am) )?(?:(?:already )?tucked (?:in|into) bed|(?:heading (?:off )?to|going to|off to) (?:bed|sleep))|i (?:have to|need to|gotta) go|i (?:m|am) (?:leaving|heading (?:off|out)))(?: now)?$/u,
    clarification:
      /^(?:(?:oh|hey|okay|ok|all right|alright|wait|so|hm|hmm) )*(?:(?:are )?you (?:leaving|heading (?:off|out|to bed)|signing off|going to bed|off to bed|ready to (?:go|hang up))|want (?:me )?to (?:hang up|end the call)|you off|heading off|off to bed)(?: now| then)?$/u,
    wordCheck: /\b(?:say|saying|hear) (?:good ?night|night|bye|goodbye)\b/u,
    returnedGoodbye:
      /^(?:(?:yeah|yes|yep|okay|alright|all right) )?(?:talk (?:to you )?tomorrow|(?:catch|see) you tomorrow)$|^(?:alright|all right|okay) (?:darling|love|babe)$/u,
    affirmative: /^(?:yes|yeah|yep|yup|uh huh)(?: please| talk (?:to you )?tomorrow)?$/u,
    goodbyeInReply: (text) =>
      /(?:^\s*night\b|\b(?:sleep well|sweet dreams|good[ -]?(?:night|bye)|bye|talk (?:to )?you (?:soon|later)|have a (?:good|great|nice) (?:day|night|walk))\b)/iu.test(
        text,
      ) ||
      farewellClause.test(text.trimEnd()) ||
      farewellClause.test(text.trimEnd().replace(/\s+\p{Lu}[\p{L}’'-]+(?=[!.…]*$)/u, "")),
    wrapUp: (reply) => /\banything else\b[^?.!]{0,75}\?\s*$/iu.test(reply),
    trailingThanks: /[.!]\s+(?=(?:(?:uh|um)[, ]+)?thank(?:s| you)\b)/iu,
    compile: (assistant) => ({
      finalGoodbye: new RegExp(
        `\\b(?:good ?night|good ?bye|bye(?: bye)?(?: for now)?|see you(?: later)?)(?: (?:${assistant}|darling|love|babe))?$`,
        "u",
      ),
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
    departure:
      /^(?:(?:bueno|vale|pues|venga) )*(?:me voy(?: a dormir| a la cama)?|ya estoy en la cama|me tengo que ir)(?: ya)?$/u,
    clarification:
      /^(?:(?:ah|oye|vale|bueno|entonces) )*(?:te vas|te despides|estas despidiendote|quieres (?:que cuelgue|colgar|terminar la llamada)|colgamos)(?: ya)?$/u,
    wordCheck: /\b(?:dicho|dijiste|oido) (?:buenas noches|adios|hasta luego)\b/u,
    returnedGoodbye: /^(?:(?:si|vale) )?hablamos manana$|^vale (?:carino|amor)$/u,
    affirmative: /^(?:si|vale|claro)(?: por favor)?$/u,
    goodbyeInReply: (text) =>
      /\b(?:buenas noches|adios|hasta (?:luego|pronto|manana)|nos vemos(?: pronto| luego)?|hablamos(?: pronto| luego)?|chao|chau|cuidate|que tengas (?:un buen dia|una buena noche|buen paseo)|que descanses|un beso)\b/u.test(
        normalizeSpanish(text),
      ),
    wrapUp: (reply) =>
      /\b(?:algo mas|necesitas algo mas|alguna cosa mas)\b[^?.!]{0,75}\?\s*$/u.test(
        normalizeSpanish(reply),
      ),
    trailingThanks:
      /[.!]\s+¡?(?=(?:(?:eh|um)[, ]+)?(?:(?:muchas|much[ií]simas|mil)\s+)?gracias\b)/iu,
    compile: (assistant) => ({
      finalGoodbye: new RegExp(
        `\\b(?:buenas noches|adios|hasta (?:manana|luego|pronto)|nos vemos(?: pronto| luego)?|chao|chau)(?: (?:${assistant}|carino|amor))?$`,
        "u",
      ),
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

type ClosingKind = "hangup" | "departure" | "signoff" | "completion" | "courtesy";

const sentenceEnded = /[.!?]\s*$/u;

function closingKind(
  text: string,
  afterWrapUp: boolean,
  rules: FarewellRules,
  wasLeaving = false,
): ClosingKind | undefined {
  if (matchesHangupRequest(text, rules)) return "hangup";
  if (rules.pack.hasQuestion(text)) return;
  if (rules.pack.rejectQuotedSpeech && rules.pack.quotedSpeech(text)) return;
  const cleaned = rules.pack.cleanForPhrases(text);
  const goodbye = rules.patterns.finalGoodbye.exec(cleaned);
  if (goodbye && !rules.pack.quotedSpeech(text)) {
    const lead = cleaned.slice(0, goodbye.index).trim();
    if (lead ? rules.pack.departure.test(lead) : wasLeaving) return "departure";
  }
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
  #previousReply?: { endMs: number; text: string };
  #lastInput = 0;
  #lastOutput = 0;
  #lastAudible = 0;
  #closed = false;
  #closing?: ClosingKind;
  #answeredWrapUp = false;
  #wasLeaving = false;
  #interruptedGoodbye = "";
  #confirming?: "goodbye" | "question" | "words";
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
      this.confirmed ||
      this.#closing === "departure" ||
      this.#closing === "signoff" ||
      (this.#closing === "completion" &&
        this.#hasGoodbyeReply() &&
        !this.#rules.pack.quotedSpeech(this.#reply))
    );
  }

  speechStarted() {
    if (!this.confirmed) return;
    if (this.#closing === "departure") {
      const goodbye = this.#reply;
      this.#startTurn();
      this.#interruptedGoodbye = goodbye.replace(/\?\s*$/u, "");
    } else this.reset();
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
        audioTimeMs > this.#replyEndMs;
      // GPT-Live can start answering a short “bye” before its transcript arrives.
      // Only split across a proven gap between the old and new replies.
      if (
        hasWords &&
        this.#previousReply &&
        typeof audioTimeMs === "number" &&
        audioTimeMs > this.#previousReply.endMs &&
        !followsReply &&
        closingPhrases(delta, false, this.#rules) === "signoff" &&
        this.#reply.startsWith(this.#previousReply.text)
      ) {
        const reply = this.#reply.slice(this.#previousReply.text.length);
        const end = this.#replyEndMs;
        this.reset();
        this.#reply = reply;
        this.#replyEndMs = end;
      }
      if (hasWords) this.#previousReply = undefined;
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
        // GPT-Live can interleave a brief listening sound with a single caller sentence.
        if (
          followsReply &&
          this.#turnPhase === "open" &&
          !this.#closing &&
          now - this.#lastInput <= 1600 &&
          this.#reply
            .trim()
            .replace(/[,.!…]+$/u, "")
            .split(/[,.!…]+\s*/u)
            .every((cue) => /^(?:oh+|ooh|ah|aj[aá]|mm+|hm+|m+[- ]?hm+|uh[- ]?huh)$/iu.test(cue))
        ) {
          this.#reply = "";
          this.#replyEndMs = undefined;
        } else this.#startTurn(duringSettle);
      }
      if (hasWords) this.#lastInput = now;
      // Keep the beginning rather than the tail: a long quotation is still a quotation.
      this.#caller = (this.#caller + delta).slice(0, 513);
      this.#closing =
        this.#caller.length <= 512
          ? closingKind(this.#caller, this.#answeredWrapUp, this.#rules, this.#wasLeaving)
          : undefined;
    } else {
      // Transcripts can lead their audio. Keep these fragments provisional until
      // new model audio arrives; releasing the old turn alone discards them.
      if (this.#turnPhase === "awaiting-release" || this.#canStartDuringSettle()) {
        this.#unconfirmedReply = (this.#unconfirmedReply + delta).slice(-512);
        return;
      }
      if (!this.#caller && this.#turnPhase !== "awaiting-caller") return;
      if (
        typeof audioTimeMs === "number" &&
        this.#replyEndMs !== undefined &&
        audioTimeMs - this.#replyEndMs > 1600 &&
        !this.pending &&
        this.#turnPhase === "open"
      )
        this.#previousReply = { endMs: this.#replyEndMs, text: this.#reply };
      this.#lastOutput = now;
      this.#reply = (this.#reply + delta).slice(-512);
      if (typeof audioTimeMs === "number") this.#replyEndMs = audioTimeMs;
    }

    clearTimeout(this.#timer);
    if (this.confirmed) this.#finishWhenQuiet();
  }

  get confirmed() {
    if (this.#closing === "hangup") return true;
    const { pack } = this.#rules;
    if (this.#closing === "departure")
      return this.#hasGoodbyeReply() && !pack.quotedSpeech(this.#reply);
    if (
      !this.#confirming ||
      this.#caller.length > 512 ||
      pack.hasQuestion(this.#caller) ||
      pack.quotedSpeech(this.#caller)
    )
      return false;
    if (this.#replyHasQuestion()) return false;
    return (
      (this.#closing === "signoff" &&
        closingPhrases(this.#caller, false, this.#rules) === "signoff") ||
      (this.#confirming === "goodbye" &&
        pack.returnedGoodbye.test(pack.cleanForPhrases(this.#caller))) ||
      (this.#confirming === "question" && pack.affirmative.test(pack.cleanForPhrases(this.#caller)))
    );
  }

  #replyHasQuestion() {
    const reply = this.#interruptedGoodbye + this.#reply;
    return this.#rules.pack.hasQuestion(
      this.#closing === "departure" || this.#interruptedGoodbye
        ? reply.replace(/\b(sleep well|sweet dreams|take care),? (?:yeah|okay|ok)\?\s*$/iu, "$1")
        : reply,
    );
  }

  #hasGoodbyeReply() {
    return this.#rules.pack.goodbyeInReply(this.#reply) && !this.#replyHasQuestion();
  }

  #canStartDuringSettle() {
    return (
      this.#turnPhase === "settling" &&
      !this.pending &&
      sentenceEnded.test(this.#caller) &&
      sentenceEnded.test(this.#reply) &&
      !this.#rules.pack.quotedSpeech(this.#caller) &&
      !(
        closingKind(this.#caller, this.#answeredWrapUp, this.#rules, this.#wasLeaving) ===
          "courtesy" && this.#hasGoodbyeReply()
      )
    );
  }

  #startTurn(awaitingRelease = false) {
    const wrapUp = this.#rules.pack.wrapUp(this.#reply);
    const reply = this.#unconfirmedReply;
    const { pack } = this.#rules;
    const candidate =
      this.#closing === "signoff" ||
      this.#closing === "completion" ||
      this.#closing === "departure";
    const goodbye = candidate && this.#hasGoodbyeReply() && !pack.quotedSpeech(this.#reply);
    const question =
      candidate &&
      pack.hasQuestion(this.#reply) &&
      pack.cleanForPhrases(this.#reply.replace(/,\s*\p{L}+\?\s*$/u, "?"));
    const leaving =
      !pack.hasQuestion(this.#caller) &&
      !pack.quotedSpeech(this.#caller) &&
      pack.departure.test(pack.cleanForPhrases(this.#caller));
    this.reset();
    this.#wasLeaving = leaving;
    if (goodbye) this.#confirming = "goodbye";
    else if (question && pack.wordCheck.test(question)) this.#confirming = "words";
    else if (question && pack.clarification.test(question)) this.#confirming = "question";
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
    this.#previousReply = undefined;
    this.#lastAudible = 0;
    this.#closing = undefined;
    this.#answeredWrapUp = false;
    this.#wasLeaving = false;
    this.#interruptedGoodbye = "";
    this.#confirming = undefined;
  }

  close() {
    this.reset();
    this.#closed = true;
  }
}
