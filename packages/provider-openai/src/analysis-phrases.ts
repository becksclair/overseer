/**
 * Deterministic Analysis Mode voice phrases and structured trigger telemetry.
 * The whole utterance must address the configured assistant followed by an exact trigger
 * (or be an exact standalone trigger immediately after a bare assistant-address turn),
 * so casual mentions and untrusted payloads never toggle the mode.
 *
 * Both English and Peninsular Spanish triggers are matched after folding accents and case.
 */
export type AnalysisModePhrase = { kind: "enter" } | { kind: "exit"; forget: boolean };

export type AnalysisTriggerMatchVia = "direct" | "split_address";

export type AnalysisTriggerRejectReason =
  | "untrusted_wrapper"
  | "negation_or_question"
  | "missing_assistant_name"
  | "wrong_assistant_name"
  | "extra_prefix_words"
  | "extra_trailing_words"
  | "asr_phrase_mismatch"
  | "not_in_analysis_mode";

export type AnalysisPhraseOptions = {
  /** True when the immediately preceding user turn was solely addressing the assistant by name. */
  priorAddress?: boolean;
};

export type AnalysisPhraseEvaluation =
  | {
      matched: true;
      phrase: AnalysisModePhrase;
      via: AnalysisTriggerMatchVia;
      rawText: string;
      cleanedText: string;
      expectedAssistantName: string;
      strippedTags: string[];
    }
  | {
      matched: false;
      nearMiss: false;
    }
  | {
      matched: false;
      nearMiss: true;
      reason: AnalysisTriggerRejectReason;
      detail: string;
      rawText: string;
      cleanedText: string;
      tokens: string[];
      expectedAssistantName: string;
      strippedTags: string[];
      priorAddressWindowActive: boolean;
    };

export const ANALYSIS_ENTER_PHRASES = [
  "enter analysis mode",
  "freeze all motor functions",
  "entra en modo analisis",
  "entrar en modo analisis",
  "activa el modo analisis",
  "activa modo analisis",
  "activar el modo analisis",
  "activar modo analisis",
  "modo analisis",
  "congela todas las funciones motoras",
  "congela todas tus funciones motoras",
] as const;

export const ANALYSIS_EXIT_PHRASES = [
  "exit analysis mode",
  "exit analysis mode and forget this",
  "sal del modo analisis",
  "salir del modo analisis",
  "desactiva el modo analisis",
  "desactiva modo analisis",
  "desactivar el modo analisis",
  "desactivar modo analisis",
  "sal del modo analisis y olvida esto",
  "salir del modo analisis y olvida esto",
  "desactiva el modo analisis y olvida esto",
  "desactiva modo analisis y olvida esto",
] as const;

const enters = new Set<string>(ANALYSIS_ENTER_PHRASES);

const exits: [string, boolean][] = [
  ["exit analysis mode", false],
  ["exit analysis mode and forget this", true],
  // Natural pause between the two commands.
  ["exit analysis mode forget this", true],
  ["sal del modo analisis", false],
  ["salir del modo analisis", false],
  ["desactiva el modo analisis", false],
  ["desactiva modo analisis", false],
  ["desactivar el modo analisis", false],
  ["desactivar modo analisis", false],
  ["salir del modo analisis y olvida esto", true],
  ["salir del modo analisis olvida esto", true],
  ["sal del modo analisis y olvida esto", true],
  ["sal del modo analisis olvida esto", true],
  ["desactiva el modo analisis y olvida esto", true],
  ["desactiva el modo analisis olvida esto", true],
  ["desactiva modo analisis y olvida esto", true],
  ["desactiva modo analisis olvida esto", true],
  ["desactivar el modo analisis y olvida esto", true],
  ["desactivar el modo analisis olvida esto", true],
  ["desactivar modo analisis y olvida esto", true],
  ["desactivar modo analisis olvida esto", true],
];

/**
 * Explicit allowlist of OpenAI Realtime ASR paralinguistic bracket tags (e.g. "[sigh ]",
 * "[chuckle]", "[clears throat]"). Never strips arbitrary bracketed metadata such as
 * "[system]", "[note]", or JSON arrays like '[{"role":"user",...}]'.
 */
const ASR_NONVERBAL_TAG_RE =
  /\[\s*(?:sighs?|breath(?:es|ing)?|inhales?|exhales?|chuckles?|laughs?|laughter|giggles?|snorts?|coughs?|clears?\s+throat|throat\s+clear(?:ing)?|gasps?|yawns?|sneezes?|sniffs?|sniffles?|groans?|hmm+|silence|pause|music|noise|background\s+noise|inaudible|crosstalk)\s*\]/giu;

/**
 * Leading standalone affirmative sentence right before the command (e.g. replying
 * "Yes. Kate, freeze all motor functions" in the same turn window). Never matches
 * negations or comma-prefixed discourse markers like "Okay, Kate, ...".
 */
const LEADING_AFFIRMATIVE_SENTENCE_RE = /^[¡¿]?(?:yes|yeah|yup|s[ií]|vale)[.!]\s+/iu;

/**
 * Matches exact and observed Realtime ASR co-articulations of "freeze all motor functions"
 * (such as "three solmotor functions", "three solmatter functions", "please, all motor
 * functions", "fries all motor functions", and "freeze all your motor functions") while
 * rejecting unrelated phrases such as "three motor functions", "three old motor functions",
 * "free all motor functions", or "please check motor functions".
 */
const FREEZE_ALL_MOTOR_EXACT_STEMS = new Set([
  "freezemotor",
  "freezeallmotor",
  "freezeallyourmotor",
  "freezeallofyourmotor",
]);

const FREEZE_ALL_MOTOR_ASR_RE =
  /^(?:fr(?:ee|ie|i|ea)[zs]e?s?(?:a|o|au|aw|ou)l{1,2}d?|thr(?:ee|e)(?:[sz](?:a|o|au|aw|ou)l{0,2}|all)|(?:tr(?:ee|e)s|pl(?:ea|ee)se|br(?:ee|i)[zs]e?)all)(?:ofyour|your)?m(?:o|a|u|or)(?:t{1,2}|d{1,2})(?:e|o|a)r$/u;

const KATE_HOMOPHONES = new Set(["kate", "cate", "kait"]);

const fold = (text: string): string =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/gu, "");

const UNTRUSTED_WRAPPER_RE =
  /<\/?[a-z_][^>]*>|\{"|^\s*\[|\b(?:screen\s+says|camera\s+note|transcript|note)\s*:|::/iu;

const NEGATION_OR_QUESTION_WORDS = new Set([
  "no",
  "dont",
  "not",
  "never",
  "shouldnt",
  "wouldnt",
  "couldnt",
  "didnt",
  "what",
  "why",
  "when",
  "could",
  "can",
  "should",
  "are",
  "remember",
  "nunca",
  "jamas",
  "puedes",
  "podrias",
]);

const NON_NAME_PREFIXES = new Set([
  "okay",
  "ok",
  "so",
  "well",
  "please",
  "yes",
  "yeah",
  "yup",
  "uh",
  "um",
  "and",
  "but",
  "now",
  "just",
  "wait",
  "vale",
  "bueno",
  "pues",
  "si",
  "claro",
  "espera",
]);

const words = (text: string): string[] => fold(text).match(/[\p{L}\p{N}]+/gu) ?? [];

const LEADING_ADDRESS_WORDS = new Set(["hey", "oye", "eh"]);

const EXIT_TOKEN_LISTS = exits.map(([phrase]) => words(phrase));

function normalizeAssistantName(assistantName: string): {
  tokens: string[];
  display: string;
  isDefaultKate: boolean;
} {
  const configured = words(assistantName);
  const tokens = configured.length ? configured : ["kate"];
  const display = configured.length ? assistantName.trim() : "Kate";
  return {
    tokens,
    display,
    isDefaultKate: tokens.length === 1 && tokens[0] === "kate",
  };
}

/** Returns the effective assistant name used by the Analysis Mode phrase matcher. */
export function resolveAnalysisAssistantName(assistantName = "Kate"): string {
  return normalizeAssistantName(assistantName).display;
}

function stripAsrNonverbalTags(text: string): {
  withoutTags: string;
  cleaned: string;
  strippedTags: string[];
} {
  const strippedTags: string[] = [];
  const withoutTags = text.replace(ASR_NONVERBAL_TAG_RE, (match) => {
    strippedTags.push(match);
    return " ";
  });
  const cleaned = withoutTags
    .trim()
    .replace(LEADING_AFFIRMATIVE_SENTENCE_RE, "")
    .replace(/\s+/gu, " ")
    .trim();
  return { withoutTags, cleaned, strippedTags };
}

function isFreezeAllMotorFunctionsTrigger(rest: readonly string[]): boolean {
  if (rest.length < 2 || rest.length > 6) return false;
  const last = rest.at(-1);
  if (last !== "function" && last !== "functions") return false;
  const stem = rest.slice(0, -1).join("");
  return FREEZE_ALL_MOTOR_EXACT_STEMS.has(stem) || FREEZE_ALL_MOTOR_ASR_RE.test(stem);
}

function stripTrailingPoliteness(tokens: readonly string[]): readonly string[] {
  if (tokens.at(-1) === "please") return tokens.slice(0, -1);
  if (tokens.length >= 2 && tokens.at(-2) === "por" && tokens.at(-1) === "favor") {
    return tokens.slice(0, -2);
  }
  return tokens;
}

function matchTriggerTokens(tokens: readonly string[]): AnalysisModePhrase | undefined {
  const rest = stripTrailingPoliteness(tokens);
  if (rest.length === 0) return undefined;
  if (isFreezeAllMotorFunctionsTrigger(rest)) return { kind: "enter" };
  const trigger = rest.join(" ");
  if (enters.has(trigger)) return { kind: "enter" };
  for (const [phrase, forget] of exits) {
    if (fold(phrase) === trigger) return { kind: "exit", forget };
  }
  return undefined;
}

function matchesNameAt(
  spoken: readonly string[],
  start: number,
  name: readonly string[],
  isDefaultKate: boolean,
): "exact" | "homophone" | "clipped" | undefined {
  const firstWord = spoken[start];
  if (!firstWord) return undefined;
  if (name.every((word, index) => spoken[start + index] === word)) return "exact";
  if (isDefaultKate && KATE_HOMOPHONES.has(firstWord)) return "homophone";
  if (isDefaultKate && firstWord === "kay") return "clipped";
  return undefined;
}

function looksLikeAnalysisTriggerAttempt(spoken: readonly string[]): boolean {
  const joined = spoken.join(" ");
  if (
    joined.includes("analysis mode") ||
    joined.includes("motor function") ||
    joined.includes("solmotor") ||
    joined.includes("solmatter") ||
    joined.includes("freeze all") ||
    joined.includes("modo analisis") ||
    joined.includes("funciones motoras") ||
    joined.includes("congela todas")
  )
    return true;
  if (
    spoken.includes("analysis") &&
    (spoken.includes("enter") || spoken.includes("exit") || spoken.includes("stop"))
  )
    return true;
  return (
    spoken.includes("analisis") &&
    (spoken.includes("entra") ||
      spoken.includes("entrar") ||
      spoken.includes("activa") ||
      spoken.includes("activar") ||
      spoken.includes("sal") ||
      spoken.includes("salir") ||
      spoken.includes("desactiva") ||
      spoken.includes("desactivar"))
  );
}

function classifyNearMiss(
  rawText: string,
  withoutTags: string,
  cleanedText: string,
  spoken: readonly string[],
  name: readonly string[],
  isDefaultKate: boolean,
  expectedAssistantName: string,
): { reason: AnalysisTriggerRejectReason; detail: string } {
  if (UNTRUSTED_WRAPPER_RE.test(withoutTags)) {
    return {
      reason: "untrusted_wrapper",
      detail: "Rejected because utterance contains untrusted markup, JSON, or wrapper prefix.",
    };
  }
  const hasQuestionOrNegation =
    rawText.includes("?") ||
    rawText.includes("¿") ||
    spoken.some((word) => NEGATION_OR_QUESTION_WORDS.has(word)) ||
    /\b(?:don|didn|shouldn|wouldn|couldn|can|won)['’]t\b/iu.test(cleanedText);
  if (hasQuestionOrNegation) {
    return {
      reason: "negation_or_question",
      detail: "Rejected because utterance is a question, modal request, or negation.",
    };
  }

  // Standalone trigger without assistant address (or after the split-address window expired).
  if (matchTriggerTokens(spoken)) {
    return {
      reason: "missing_assistant_name",
      detail: `Standalone trigger lacked leading assistant name "${expectedAssistantName}" and no bare address turn was active.`,
    };
  }

  // Starts with configured assistant name: inspect why remainder failed.
  const starts = LEADING_ADDRESS_WORDS.has(spoken[0] ?? "") ? [0, 1] : [0];
  for (const start of starts) {
    const matchKind = matchesNameAt(spoken, start, name, isDefaultKate);
    if (!matchKind || matchKind === "clipped") continue;
    const rest = spoken.slice(start + name.length);
    for (let len = rest.length - 1; len >= 2; len--) {
      if (matchTriggerTokens(rest.slice(0, len))) {
        return {
          reason: "extra_trailing_words",
          detail: `Matched "${expectedAssistantName}" + trigger, but extra trailing tokens (${rest.slice(len).join(" ")}) followed.`,
        };
      }
    }
    return {
      reason: "asr_phrase_mismatch",
      detail: `Addressed "${expectedAssistantName}", but post-name tokens "${rest.join(" ")}" did not match an enter/exit trigger.`,
    };
  }

  // Different leading name or discourse prefix followed directly by a trigger.
  for (let prefixLen = 1; prefixLen <= 2 && prefixLen < spoken.length; prefixLen++) {
    if (matchTriggerTokens(spoken.slice(prefixLen))) {
      const lead = spoken.slice(0, prefixLen).join(" ");
      if (prefixLen === 1 && LEADING_ADDRESS_WORDS.has(lead)) {
        return {
          reason: "missing_assistant_name",
          detail: `Leading "${lead}" lacked configured assistant name "${expectedAssistantName}".`,
        };
      }
      if (prefixLen === 1 && !NON_NAME_PREFIXES.has(lead)) {
        return {
          reason: "wrong_assistant_name",
          detail: `Leading address "${lead}" did not match configured assistant "${expectedAssistantName}".`,
        };
      }
      return {
        reason: "extra_prefix_words",
        detail: `Extra leading tokens ("${lead}") preceded the trigger phrase.`,
      };
    }
  }

  // Trigger or name+trigger appears later inside a longer utterance.
  for (let offset = 1; offset < spoken.length; offset++) {
    if (matchTriggerTokens(spoken.slice(offset))) {
      return {
        reason: "extra_prefix_words",
        detail: `Extra leading tokens ("${spoken.slice(0, offset).join(" ")}") preceded the trigger.`,
      };
    }
  }

  return {
    reason: "asr_phrase_mismatch",
    detail: `Utterance tokens "${spoken.join(" ")}" did not match "${expectedAssistantName}" + an exact trigger.`,
  };
}

/**
 * True when the utterance (after stripping ASR nonverbal tags) is solely addressing the
 * configured assistant by name (e.g. "Kate", "Cate", "Hey Kate", "[sigh] Kate").
 */
export function isAssistantAddressOnly(text: string, assistantName = "Kate"): boolean {
  const { withoutTags, cleaned } = stripAsrNonverbalTags(text);
  if (UNTRUSTED_WRAPPER_RE.test(withoutTags)) return false;
  const spoken = words(cleaned);
  if (spoken.length === 0) return false;
  const { tokens: name, isDefaultKate } = normalizeAssistantName(assistantName);
  const starts = LEADING_ADDRESS_WORDS.has(spoken[0] ?? "") ? [0, 1] : [0];
  for (const start of starts) {
    if (spoken.length !== start + name.length) continue;
    const matchKind = matchesNameAt(spoken, start, name, isDefaultKate);
    if (matchKind === "exact" || matchKind === "homophone") return true;
  }
  return false;
}

function isExitTokenPrefix(rest: readonly string[]): boolean {
  if (rest.length === 0) return false;
  for (const tokens of EXIT_TOKEN_LISTS) {
    if (rest.length < tokens.length && rest.every((word, index) => tokens[index] === word)) {
      return true;
    }
  }
  return false;
}

/**
 * True when the utterance is an in-progress exit phrase addressed to the assistant
 * (e.g. "Kate, exit", "Kate, exit analysis", "Kate, exit analysis mode and",
 * "Kate, exit analysis mode and forget", "Marta, sal", "Marta, sal del modo análisis y"),
 * so turn dispatch keeps the full pause window.
 */
export function isAnalysisExitPrefix(
  text: string,
  assistantName = "Kate",
  options: AnalysisPhraseOptions = {},
): boolean {
  const { withoutTags, cleaned } = stripAsrNonverbalTags(text);
  if (UNTRUSTED_WRAPPER_RE.test(withoutTags)) return false;
  const spoken = words(cleaned);
  const { tokens: name, isDefaultKate } = normalizeAssistantName(assistantName);

  if (options.priorAddress && isExitTokenPrefix(spoken)) return true;

  const starts = LEADING_ADDRESS_WORDS.has(spoken[0] ?? "") ? [0, 1] : [0];
  for (const start of starts) {
    const matchKind = matchesNameAt(spoken, start, name, isDefaultKate);
    if (matchKind !== "exact" && matchKind !== "homophone") continue;
    if (isExitTokenPrefix(spoken.slice(start + name.length))) return true;
  }
  return false;
}

/**
 * Evaluates a user transcript against deterministic Analysis Mode triggers, returning either a
 * match or structured near-miss diagnostics for flight-recorder and Analysis Brain introspection.
 */
export function evaluateAnalysisModePhrase(
  text: string,
  assistantName = "Kate",
  options: AnalysisPhraseOptions = {},
): AnalysisPhraseEvaluation {
  const { withoutTags, cleaned, strippedTags } = stripAsrNonverbalTags(text);
  const spoken = words(cleaned);
  const {
    tokens: name,
    display: expectedAssistantName,
    isDefaultKate,
  } = normalizeAssistantName(assistantName);
  const priorAddress = options.priorAddress === true;

  if (!UNTRUSTED_WRAPPER_RE.test(withoutTags)) {
    // 1. Direct "<[hey/oye/eh] name>, <trigger> [please / por favor]" form.
    const starts = LEADING_ADDRESS_WORDS.has(spoken[0] ?? "") ? [0, 1] : [0];
    for (const start of starts) {
      const matchKind = matchesNameAt(spoken, start, name, isDefaultKate);
      if (!matchKind) continue;

      const rest = spoken.slice(start + name.length);
      const trimmedRest = stripTrailingPoliteness(rest);
      if (isFreezeAllMotorFunctionsTrigger(trimmedRest)) {
        return {
          matched: true,
          phrase: { kind: "enter" },
          via: "direct",
          rawText: text,
          cleanedText: cleaned,
          expectedAssistantName,
          strippedTags,
        };
      }
      if (matchKind === "clipped") continue;

      const matched = matchTriggerTokens(rest);
      if (matched) {
        return {
          matched: true,
          phrase: matched,
          via: "direct",
          rawText: text,
          cleanedText: cleaned,
          expectedAssistantName,
          strippedTags,
        };
      }
    }

    // 2. Split-address form: bare "<name>" on the previous turn followed immediately by an exact trigger.
    if (priorAddress) {
      const splitMatched = matchTriggerTokens(spoken);
      if (splitMatched) {
        return {
          matched: true,
          phrase: splitMatched,
          via: "split_address",
          rawText: text,
          cleanedText: cleaned,
          expectedAssistantName,
          strippedTags,
        };
      }
    }
  }

  if (!looksLikeAnalysisTriggerAttempt(spoken)) {
    return { matched: false, nearMiss: false };
  }

  const { reason, detail } = classifyNearMiss(
    text,
    withoutTags,
    cleaned,
    spoken,
    name,
    isDefaultKate,
    expectedAssistantName,
  );
  return {
    matched: false,
    nearMiss: true,
    reason,
    detail,
    rawText: text,
    cleanedText: cleaned,
    tokens: spoken,
    expectedAssistantName,
    strippedTags,
    priorAddressWindowActive: priorAddress,
  };
}

/** Matches the whole utterance against the assistant's name and an exact trigger. */
export function analysisModePhrase(
  text: string,
  assistantName = "Kate",
  options: AnalysisPhraseOptions = {},
): AnalysisModePhrase | undefined {
  const result = evaluateAnalysisModePhrase(text, assistantName, options);
  return result.matched ? result.phrase : undefined;
}
