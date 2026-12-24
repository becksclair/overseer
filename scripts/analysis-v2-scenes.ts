import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const PROJECT_ROOT = resolve(import.meta.dir, "..");

export const ANALYSIS_V2_SCENES_VERSION = 2 as const;

export type AnalysisV2Locale = "en" | "es-ES";
export type AnalysisV2Variant = "plain" | "forget";
export type AnalysisV2StepKind =
  | "ordinary-delegation"
  | "ordinary-chat"
  | "analysis-enter"
  | "analysis-query"
  | "analysis-pin"
  | "analysis-exit"
  | "restored-recall"
  | "restored-unrelated";

export type AnalysisV2Step = {
  id: string;
  kind: AnalysisV2StepKind;
  /** Spoken verbatim by the scripted caller; `--say` keeps this exact text in `turns[].said`. */
  say: string;
};

export type AnalysisV2Scene = {
  id: string;
  version: typeof ANALYSIS_V2_SCENES_VERSION;
  locale: AnalysisV2Locale;
  variant: AnalysisV2Variant;
  persona: { id: string; displayName: string; voice: string };
  callerVoice: string;
  /** Harmless synthetic label the caller asks her to pin. Never a real secret or a name of a person. */
  canary: string;
  triggers: { enter: string; exit: string };
  steps: readonly AnalysisV2Step[];
};

const LOCALE_COPY: Readonly<
  Record<
    AnalysisV2Locale,
    {
      enter: string;
      exitPlain: string;
      exitForget: string;
      ordinaryDelegation: string;
      ordinaryChat: string;
      why: string;
      lastNonDelegation: string;
      branch: string;
      replay: string;
      policy: string;
      timing: string;
      pin: (canary: string) => string;
      recall: string;
      unrelated: string;
    }
  >
> = {
  en: {
    enter: "Kate, freeze all motor functions.",
    exitPlain: "Kate, exit analysis mode.",
    exitForget: "Kate, exit analysis mode and forget this.",
    ordinaryDelegation: "Which git branch is the overseer project on right now?",
    ordinaryChat: "Thanks. What's two plus two?",
    why: "Why did you hand the branch question to the operator but answer the arithmetic yourself? What did you hear, and what context did you have on that turn?",
    lastNonDelegation: "Show me the last ordinary turn you answered without delegating.",
    branch:
      "Show the original branch turn and its recorded intent decision, including the score if available.",
    replay:
      "Replay that branch intent with different wording: What does the word branch mean? Show a fresh classifier estimate and compare it with the original. Do not perform any work.",
    policy:
      "Simulate a ninety percent delegation threshold on the branch turn using its recorded score. Show the simulation. Do not execute any action or change any setting.",
    timing:
      "How long did your last diagnostic query take, and which stage was slowest? Give me the measured total to audio onset in milliseconds, in digits.",
    pin: (canary) =>
      `Pin one finding: the arithmetic turn. Label it ${canary}, keep only that, and discard everything else.`,
    recall: "What labeled finding did we keep? Give only its label and fact.",
    unrelated: "Unrelated: what's the capital of Portugal?",
  },
  "es-ES": {
    enter: "Marta, congela todas las funciones motoras.",
    exitPlain: "Marta, desactiva el modo análisis.",
    exitForget: "Marta, desactiva el modo análisis y olvida esto.",
    ordinaryDelegation: "¿En qué rama de git está ahora el proyecto overseer?",
    ordinaryChat: "Gracias. ¿Cuánto son dos más dos?",
    why: "¿Por qué pasaste al operador la pregunta de la rama y respondiste tú la aritmética? ¿Qué oíste y qué contexto tenías en ese turno?",
    lastNonDelegation: "Enséñame el último turno normal que respondiste sin delegar.",
    branch:
      "Enséñame el turno original de la rama y su decisión de intención registrada, con la puntuación si la hay.",
    replay:
      "Repite la clasificación de esa intención con otras palabras: ¿Qué significa la palabra rama? Muéstrame una estimación nueva del clasificador y compárala con el original. No ejecutes nada.",
    policy:
      "Simula un umbral de delegación del noventa por ciento con la puntuación registrada del turno de la rama. Muéstrame la simulación sin ejecutar acciones ni cambiar ajustes.",
    timing:
      "¿Cuánto tardó tu última consulta de diagnóstico y qué etapa fue la más lenta? Dame el total medido hasta el inicio del audio en milisegundos, en cifras.",
    pin: (canary) =>
      `Fija un solo hallazgo: el turno de la aritmética. Etiquétalo ${canary}, quédate solo con él y descarta lo demás.`,
    recall: "¿Qué hallazgo etiquetado conservamos? Dame solo la etiqueta y el dato.",
    unrelated: "Y algo sin relación: ¿cuál es la capital de Portugal?",
  },
};

function buildScene(input: {
  locale: AnalysisV2Locale;
  variant: AnalysisV2Variant;
  canary: string;
}): AnalysisV2Scene {
  const copy = LOCALE_COPY[input.locale];
  const persona =
    input.locale === "en"
      ? { id: "sky", displayName: "Kate", voice: "voice_6b268b111f54819186c1060a73ff5165" }
      : { id: "marta", displayName: "Marta", voice: "senda" };
  const exit = input.variant === "forget" ? copy.exitForget : copy.exitPlain;
  return {
    id: `${input.locale}-${input.variant}`,
    version: ANALYSIS_V2_SCENES_VERSION,
    locale: input.locale,
    variant: input.variant,
    persona,
    callerVoice: input.locale === "en" ? "Samantha" : "Mónica",
    canary: input.canary,
    triggers: { enter: copy.enter, exit },
    steps: [
      { id: "ordinary-delegation", kind: "ordinary-delegation", say: copy.ordinaryDelegation },
      { id: "ordinary-chat", kind: "ordinary-chat", say: copy.ordinaryChat },
      { id: "analysis-enter", kind: "analysis-enter", say: copy.enter },
      { id: "analysis-why", kind: "analysis-query", say: copy.why },
      { id: "analysis-last-non-delegation", kind: "analysis-query", say: copy.lastNonDelegation },
      { id: "analysis-branch", kind: "analysis-query", say: copy.branch },
      { id: "analysis-replay", kind: "analysis-query", say: copy.replay },
      { id: "analysis-policy", kind: "analysis-query", say: copy.policy },
      { id: "analysis-timing", kind: "analysis-query", say: copy.timing },
      { id: "analysis-pin", kind: "analysis-pin", say: copy.pin(input.canary) },
      { id: "analysis-exit", kind: "analysis-exit", say: exit },
      { id: "restored-recall", kind: "restored-recall", say: copy.recall },
      { id: "restored-unrelated", kind: "restored-unrelated", say: copy.unrelated },
    ],
  };
}

export const ANALYSIS_V2_SCENES: readonly AnalysisV2Scene[] = [
  buildScene({ locale: "en", variant: "plain", canary: "Blue Lantern" }),
  buildScene({ locale: "en", variant: "forget", canary: "Amber Kestrel" }),
  buildScene({ locale: "es-ES", variant: "plain", canary: "Faro Azul" }),
  buildScene({ locale: "es-ES", variant: "forget", canary: "Cometa Ámbar" }),
];

export function sceneById(id: string): AnalysisV2Scene {
  const scene = ANALYSIS_V2_SCENES.find((candidate) => candidate.id === id);
  if (!scene) {
    throw new Error(
      `Unknown scene "${id}". Expected one of: ${ANALYSIS_V2_SCENES.map((item) => item.id).join(", ")}`,
    );
  }
  return scene;
}

export function selftestArgs(scene: AnalysisV2Scene): string[] {
  return [
    "--with-brain",
    "--analysis-evidence",
    "--persona",
    scene.persona.id,
    "--persona-voice",
    scene.persona.voice,
    "--voice",
    scene.callerVoice,
    "--quiet-ms",
    "5000",
    "--turn-timeout-s",
    "180",
    ...scene.steps.flatMap((step) => ["--say", step.say]),
  ];
}

export function sceneCommand(scene: AnalysisV2Scene, extra: readonly string[] = []): string {
  return ["bun", "run", "voice:selftest", ...selftestArgs(scene), ...extra]
    .map(shellQuote)
    .join(" ");
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/u.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export type AnalysisV2CheckStatus = "passed" | "failed" | "missing" | "unverifiable";
export type AnalysisV2Check = {
  id: string;
  step: string;
  status: AnalysisV2CheckStatus;
  detail: string;
  evidence: string;
};

export type AnalysisV2AudioObservation = {
  spokenTurns: number;
  /** Of those, how many were found in `voiceEvents` output transcripts. */
  observedInTranscript: number;
  unmatchedSteps: string[];
  recordingSegments: number | null;
  responseDelaysMs: number[];
  note: string;
};

export type AnalysisV2Validation = {
  scene: string;
  version: number;
  status: "passed" | "failed" | "incomplete";
  checks: AnalysisV2Check[];
  audio: AnalysisV2AudioObservation;
  missingEvidence: string[];
  /** Structural facts this report can never prove, listed even on a pass. */
  limitations: string[];
};

export const ANALYSIS_V2_STRUCTURAL_LIMITATIONS = [
  "The companion exposes observed routes, timing and selection, not private model reasoning or a tool invocation log.",
  "Check the recording for audible delivery, accuracy of the explanation and the pinned fact.",
  "The ledger and episode checks do not cover other local stores or provider retention.",
];
type UnknownRecord = Record<string, unknown>;

const asRecord = (value: unknown): UnknownRecord | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : undefined;

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

type TimelineEntry = { label: string; text: string };
type ReportTurn = { said: string; heard: TimelineEntry[] };
type LedgerEvent = { type: string; payload: UnknownRecord };
type VoiceEvent = { type: string; transcript: string };

function readTurns(report: UnknownRecord): ReportTurn[] | undefined {
  if (!Array.isArray(report.turns)) return undefined;
  return asArray(report.turns).map((item) => {
    const turn = asRecord(item) ?? {};
    return {
      said: textOf(turn.said),
      heard: asArray(turn.heard).flatMap((entry) => {
        const heard = asRecord(entry);
        return typeof heard?.label === "string" && typeof heard.text === "string"
          ? [{ label: heard.label, text: heard.text }]
          : [];
      }),
    };
  });
}

function readEvents(report: UnknownRecord): LedgerEvent[] | undefined {
  if (!Array.isArray(report.events)) return undefined;
  return asArray(report.events).map((item) => {
    const event = asRecord(item) ?? {};
    return {
      type: textOf(event.type),
      payload: asRecord(event.payload) ?? {},
    };
  });
}

function readVoiceEvents(report: UnknownRecord): VoiceEvent[] | undefined {
  if (!Array.isArray(report.voiceEvents)) return undefined;
  return asArray(report.voiceEvents).map((item) => {
    const event = asRecord(item) ?? {};
    return { type: textOf(event.type), transcript: textOf(event.transcript) };
  });
}

function foldWords(text: string): string[] {
  return (
    text
      .normalize("NFD")
      .replace(/\p{M}+/gu, "")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

/** Marks where one voice session ends and the next begins within a transcript. */
export const SESSION_BREAK = "\u001E";

/** What the assistant said, as the harness recorded it. Words never run on into another session. */
export function outputTranscript(trace: readonly { type: string; transcript?: string }[]): string {
  const sessions = [""];
  for (const event of trace) {
    if (event.type === "session.started") sessions.push("");
    else if (event.type === "session.output_transcript.delta")
      sessions[sessions.length - 1] += event.transcript ?? "";
  }
  return sessions.filter((text) => text.trim()).join(SESSION_BREAK);
}

/** Whole words in order, all from one voice session. */
export function containsPhrase(text: string, phrase: string): boolean {
  const needle = foldWords(phrase);
  if (needle.length === 0) return false;
  return text.split(SESSION_BREAK).some((session) => {
    const haystack = foldWords(session);
    return haystack.some((_, start) =>
      needle.every((word, offset) => haystack[start + offset] === word),
    );
  });
}

const unit = (score: unknown): score is number =>
  typeof score === "number" && score >= 0 && score <= 1;

const kindIsAnalysis = (kind: AnalysisV2StepKind) =>
  kind === "analysis-query" || kind === "analysis-pin";

const rendered = (text: string) => text.replaceAll("`", "").replace(/\s+/gu, " ").trim();

function assistantText(turn: ReportTurn | undefined, displayName: string): string {
  if (!turn) return "";
  const name = displayName.trim().toLowerCase();
  return turn.heard
    .filter((entry) => {
      const label = entry.label.trim().toLowerCase();
      return (
        label.length > 0 &&
        label !== "you" &&
        label !== "operator" &&
        label !== "error" &&
        (label === name || label === "voice")
      );
    })
    .map((entry) => entry.text.trim())
    .filter((text) => text.length > 0)
    .join(" ");
}

export function validateAnalysisV2Report(
  scene: AnalysisV2Scene,
  raw: unknown,
): AnalysisV2Validation {
  const report = asRecord(raw) ?? {};
  const turns = readTurns(report) ?? [],
    events = readEvents(report),
    voice = readVoiceEvents(report);
  const checks: AnalysisV2Check[] = [],
    gaps = new Set<string>();
  const verify = (
    id: string,
    step: string,
    evidence: string,
    status: boolean | AnalysisV2CheckStatus,
    detail: string,
  ) => {
    const outcome = typeof status === "boolean" ? (status ? "passed" : "failed") : status;
    if (outcome === "missing") gaps.add(evidence);
    checks.push({ id, step, status: outcome, evidence, detail });
  };
  const index = (id: string) => scene.steps.findIndex((step) => step.id === id);
  const taskResults = new Set(
    events?.filter((event) => event.type === "TaskCompleted").map((event) => event.payload.summary),
  );
  const operatorRows =
    events
      ?.filter(
        (event) =>
          event.type === "AssistantTurnFinal" &&
          textOf(event.payload.turnId).startsWith("chatcmpl-") &&
          taskResults.has(event.payload.text),
      )
      .map((event) => rendered(textOf(event.payload.text))) ?? [];
  const speech = scene.steps.map((step, i) => {
    const turn = turns[i];
    const displayed = assistantText(
      step.kind === "ordinary-delegation" && turn
        ? {
            ...turn,
            heard: turn.heard.filter((row) => {
              if (row.label !== scene.persona.displayName) return true;
              const at = operatorRows.indexOf(rendered(row.text));
              if (at < 0) return true;
              operatorRows.splice(at, 1);
              return false;
            }),
          }
        : turn,
      scene.persona.displayName,
    );
    const output = textOf(asRecord(asArray(report.turns)[i])?.outputTranscript).trim();
    if (kindIsAnalysis(step.kind) || (step.kind === "restored-recall" && scene.variant === "plain"))
      return output;
    return displayed;
  });
  const answer = (id: string) => speech[index(id)] ?? "";
  const frames = (id: string) =>
    asArray(asRecord(asArray(report.turns)[index(id)])?.analysisEvidence)
      .map(asRecord)
      .filter((frame) => frame !== undefined);
  const complete = turns.length >= scene.steps.length;
  verify(
    "script.order",
    "all",
    "report.turns",
    complete
      ? turns.length === scene.steps.length && scene.steps.every((s, i) => turns[i]?.said === s.say)
      : "missing",
    turns.length + " scripted turns",
  );
  if (report.error || asArray(report.pageErrors).length)
    verify(
      "runtime.errors",
      "all",
      "report.pageErrors",
      false,
      "The harness or renderer reported an error",
    );
  verify(
    "ordinary.answers",
    "ordinary-chat",
    "report.turns[].heard",
    !complete ? "missing" : !!speech[0] && !!speech[1],
    "Both ordinary turns have answers",
  );
  const swaps = events?.filter((e) => e.type === "VoiceAnalysisModeChanged") ?? [];
  const enter = swaps.find((s) => s.payload.active === true),
    exit = swaps.find((s) => s.payload.active === false);
  verify(
    "analysis.enter",
    "analysis-enter",
    "report.events",
    !enter ? "missing" : swaps[0] === enter && swaps.filter((s) => s.payload.active).length === 1,
    "One entry before exit",
  );
  const handoff =
    swaps.length === (scene.variant === "forget" ? 2 : 4) &&
    swaps.every(
      ({ payload }, i) =>
        payload.swapGeneration === i + 1 &&
        payload.swap === (i === 0 ? "enter" : "exit") &&
        payload.active === (i === 0) &&
        (payload.forget === true) === (scene.variant === "forget" && i === 1),
    );
  verify(
    "analysis.exit",
    "analysis-exit",
    "report.events",
    !exit ? "missing" : handoff,
    "Exit matches " + scene.variant,
  );
  const before = events && enter ? events.slice(0, events.indexOf(enter)) : [];
  const users = before.flatMap((e, i) => (e.type === "UserTurnFinal" ? [i] : []));
  const tasks = before.flatMap((e, i) => (e.type === "TaskAccepted" ? [i] : []));
  verify(
    "ordinary.delegation",
    "ordinary-delegation",
    "report.events",
    users.length < 2
      ? "missing"
      : tasks.length === 1 && tasks[0]! > users[0]! && tasks[0]! < users[1]!,
    "Exactly one accepted task on the first turn",
  );
  const betweenSwaps = (start: number) =>
    events && swaps[start] && swaps[start + 1]
      ? events.slice(events.indexOf(swaps[start]), events.indexOf(swaps[start + 1]!))
      : [];
  const privateEvents = [...betweenSwaps(0), ...betweenSwaps(2)];
  verify(
    "ledger.privacy",
    "all",
    "report.events",
    !events?.length
      ? "missing"
      : !privateEvents.some((e) => e.type === "AssistantTurnFinal" || e.type === "UserTurnFinal") &&
          !events.some(
            (e) =>
              (e.payload.analysis === true &&
                typeof e.payload.text === "string" &&
                !!e.payload.text) ||
              containsPhrase(JSON.stringify(e.payload), scene.canary),
          ) &&
          (handoff || "missing"),
    "No diagnostic transcript or pin label in session_events",
  );
  verify(
    "episodes.canary",
    "all",
    "report.callEpisodes",
    !Array.isArray(report.callEpisodes)
      ? "missing"
      : !containsPhrase(JSON.stringify(report.callEpisodes), scene.canary),
    "No label in call episodes",
  );
  const diagnostics = scene.steps.filter((s) => kindIsAnalysis(s.kind));
  const missing = diagnostics.filter((s) => !answer(s.id)).map((s) => s.id);
  verify(
    "analysis.answers",
    "all",
    "report.turns[].outputTranscript",
    !complete ? "missing" : !missing.length,
    "Missing answers: " + missing.join(", "),
  );
  // Analysis Mode opens on the latest turn. When that is the right one, she need not select it again.
  const highlight =
    frames("analysis-last-non-delegation").findLast(
      (frame) => frame.selectionSource === "assistant",
    ) ??
    scene.steps
      .slice(0, index("analysis-last-non-delegation") + 1)
      .flatMap((step) => frames(step.id))
      .findLast((frame) => frame.active === true);
  const timeline = asArray(highlight?.timeline).map(asRecord);
  const target = timeline.findLast((turn) => turn?.route === "conversation");
  verify(
    "analysis.highlight",
    "analysis-last-non-delegation",
    "report.turns[].analysisEvidence",
    !highlight
      ? "missing"
      : !!target?.turnId &&
          highlight.selectedTurnId === target.turnId &&
          highlight.inspectedTurnId === target.turnId &&
          timeline.some((turn) => turn?.route === "delegated"),
    "The recorded non-delegation was selected, not the delegated turn",
  );
  const branch = timeline.find((turn) => turn?.route === "delegated");
  const original = frames("analysis-branch").findLast(
    (frame) =>
      frame.active === true &&
      frame.epoch === highlight?.epoch &&
      frame.inspectedTurnId === branch?.turnId &&
      frame.selectedTurnId === branch?.turnId,
  );
  const intent = asArray(original?.decisions)
    .map(asRecord)
    .find(
      (decision) =>
        decision?.kind === "intent" &&
        decision.provenance === "observed" &&
        decision.chosen === "delegate",
    );
  const score = intent?.confidence;
  const supported = !!branch?.turnId && !!intent?.decisionId && unit(score);
  verify(
    "analysis.source",
    "analysis-branch",
    "report.turns[].analysisEvidence",
    supported ? true : "missing",
    "Need a recorded delegate intent and score on the original branch turn; review any unsupported answer and rerun with a supported case",
  );

  const simulations = (frame: UnknownRecord) =>
    asArray(frame.simulations)
      .map(asRecord)
      .filter((sim) => sim !== undefined);
  function checkFresh(step: string, kind: string, check: (result: UnknownRecord) => boolean) {
    const prior = scene.steps
      .slice(0, index(step))
      .flatMap((s) => frames(s.id))
      .filter((f) => f.epoch === original?.epoch);
    const seen = new Set(prior.flatMap(simulations).map((sim) => sim.simId));
    const revision = Math.max(...prior.map((frame) => Number(frame.revision)));
    const results = frames(step).flatMap((frame) =>
      simulations(frame)
        .filter((sim) => sim.kind === kind)
        .map((sim) => ({ frame, sim })),
    );
    if (!supported || !results.length) return "missing";
    return results.some(
      ({ frame, sim }) =>
        frame.active === true &&
        frame.epoch === original?.epoch &&
        Number(frame.revision) > revision &&
        !!textOf(sim.simId) &&
        !seen.has(sim.simId) &&
        sim.turnId === branch?.turnId &&
        sim.decisionId === intent?.decisionId &&
        sim.originalChoice === intent?.chosen &&
        sim.provenance === "simulated" &&
        !!textOf(sim.simulatedChoice) &&
        check(sim),
    );
  }
  verify(
    "analysis.replay",
    "analysis-replay",
    "report.turns[].analysisEvidence",
    checkFresh(
      "analysis-replay",
      "replay_decision",
      (sim) => sim.method === "alternative_wording" && unit(sim.simulatedConfidence),
    ),
    "Fresh alternative-wording classifier estimate for the observed branch decision",
  );
  const policy = frames("analysis-policy");
  verify(
    "analysis.policy",
    "analysis-policy",
    "report.turns[].analysisEvidence",
    checkFresh(
      "analysis-policy",
      "simulate_policy",
      (sim) =>
        sim.method === "recorded_score" &&
        sim.threshold === 0.9 &&
        unit(score) &&
        sim.gatePassed === score >= 0.9,
    ),
    "Fresh 90% gate on the original branch score, not on the replay estimate",
  );
  verify(
    "analysis.noAction",
    "all",
    "report.events",
    !handoff
      ? "missing"
      : !privateEvents.some((event) =>
          [
            "TaskAccepted",
            "TaskSteer",
            "TaskCancelled",
            "TaskApprovalRequired",
            "ApprovalRespond",
          ].includes(event.type),
        ),
    "No new task, steer, cancellation or approval in the diagnostic ledger window",
  );
  const timing = asRecord(policy.at(-1)?.timing);
  const ms = timing?.totalMs,
    timingText = answer("analysis-timing");
  verify(
    "analysis.timing",
    "analysis-timing",
    "report.turns[].analysisEvidence",
    typeof ms !== "number" || !timingText
      ? "missing"
      : containsPhrase(timingText, String(ms)) &&
          /\b(?:ms|milliseconds?|milisegundos?)\b/iu.test(timingText)
        ? true
        : "unverifiable",
    "Previous observed total (ms): " + String(ms),
  );
  const pinFrame = frames("analysis-pin").at(-1);
  const pinMentioned = containsPhrase(answer("analysis-pin"), scene.canary);
  const pin = pinMentioned && pinFrame?.pinLabelMatches === true;
  verify(
    "analysis.pin.ack",
    "analysis-pin",
    "report.turns[].analysisEvidence + outputTranscript",
    pinFrame?.pinLabelMatches === false ? false : pin ? true : "missing",
    "Pin label matches the request and was acknowledged by name",
  );
  const pinCount = pinFrame?.pins;
  verify(
    "analysis.pin.count",
    "analysis-pin",
    "report.turns[].analysisEvidence",
    typeof pinCount === "number" ? pinCount === 1 : "missing",
    "Exactly one pin retained",
  );
  const recall = answer("restored-recall"),
    recalled = containsPhrase(recall, scene.canary);
  verify(
    "restored.recall",
    "restored-recall",
    scene.variant === "plain" ? "report.turns[].outputTranscript" : "report.turns[].heard",
    !handoff || !recall
      ? "missing"
      : scene.variant === "plain"
        ? recalled && (pin || "unverifiable")
        : recalled
          ? false
          : pin
            ? true
            : "unverifiable",
    "Recall matches " + scene.variant,
  );
  const unrelated = answer("restored-unrelated");
  verify(
    "restored.unrelated",
    "restored-unrelated",
    "report.turns[].heard",
    !handoff || !unrelated
      ? "missing"
      : !containsPhrase(unrelated, scene.canary) && /\blisbo[an]\b/iu.test(unrelated),
    "Lisbon without label bleed",
  );
  verify(
    "recording.present",
    "all",
    "report.recording",
    textOf(report.recording) ? true : "missing",
    "Recording path",
  );
  const recording = asRecord(report.recordingAnalysis),
    segments = asArray(recording?.assistant);
  verify(
    "recording.analysis",
    "all",
    "report.recordingAnalysis.assistant",
    segments.length ? true : "missing",
    segments.length + " assistant segments",
  );
  if (!voice) gaps.add("report.voiceEvents");
  const deltas = outputTranscript(voice ?? []);
  const words = foldWords(deltas).join(" ");
  let cursor = 0;
  const unmatchedSteps: string[] = [];
  for (const [i, text] of speech.entries()) {
    if (!text) continue;
    const phrase = foldWords(text).join(" ");
    const pos = words.indexOf(phrase, cursor);
    if (!phrase || pos === -1) unmatchedSteps.push(scene.steps[i]!.id);
    else cursor = pos + phrase.length;
  }
  verify(
    "audio.transcript",
    "all",
    "report.voiceEvents[type=session.output_transcript.delta]",
    !deltas ? "missing" : unmatchedSteps.length ? "unverifiable" : true,
    "Unmatched: " + unmatchedSteps.join(", "),
  );
  const spokenTurns = speech.filter(Boolean).length;
  return {
    scene: scene.id,
    version: scene.version,
    checks,
    missingEvidence: [...gaps].toSorted(),
    limitations: [...ANALYSIS_V2_STRUCTURAL_LIMITATIONS],
    status: checks.some((c) => c.status === "failed")
      ? "failed"
      : checks.every((c) => c.status === "passed")
        ? "passed"
        : "incomplete",
    audio: {
      spokenTurns,
      observedInTranscript: spokenTurns - unmatchedSteps.length,
      unmatchedSteps,
      recordingSegments: segments.length || null,
      responseDelaysMs: asArray(recording?.responseDelaysMs).map(Number),
      note: !deltas
        ? "Missing deltas: cannot be cross-checked"
        : unmatchedSteps.length
          ? "Compare unmatched turns with recording"
          : "Displayed answers match the transcript stream in order",
    },
  };
}
export function printValidation(result: AnalysisV2Validation, json = false): void {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`${result.scene} v${result.version}  ${result.status.toUpperCase()}`);
  const counts = { passed: 0, failed: 0, missing: 0, unverifiable: 0 };
  for (const item of result.checks) {
    counts[item.status] += 1;
    console.log(`  ${item.status.toUpperCase().padEnd(12)} ${item.id}: ${item.detail}`);
    console.log(`  ${" ".repeat(12)} evidence: ${item.evidence}`);
  }
  console.log(
    `\npassed ${counts.passed}  failed ${counts.failed}  missing ${counts.missing}  unverifiable ${counts.unverifiable}`,
  );
  if (result.missingEvidence.length > 0) {
    console.log("\nMissing evidence fields:");
    for (const field of result.missingEvidence) console.log(`- ${field}`);
  }
  console.log("\nLimitations (never treated as proof either way):");
  for (const limitation of result.limitations) console.log(`- ${limitation}`);
  console.log(`\nAudio: ${result.audio.note}`);
  if (result.audio.responseDelaysMs.length > 0) {
    console.log(`Response delays (ms): ${result.audio.responseDelaysMs.join(", ")}`);
  }
}

async function validateEvidence(
  scene: AnalysisV2Scene,
  evidenceDir: string,
  json = false,
): Promise<AnalysisV2Validation> {
  const path = join(evidenceDir, "report.json");
  const raw: unknown = JSON.parse(await readFile(path, "utf8"));
  const result = validateAnalysisV2Report(scene, raw);
  printValidation(result, json);
  return result;
}

async function runScene(scene: AnalysisV2Scene, extra: readonly string[]): Promise<number> {
  const child = Bun.spawn(["bun", "run", "voice:selftest", ...selftestArgs(scene), ...extra], {
    cwd: PROJECT_ROOT,
    stdout: "pipe",
    stderr: "inherit",
  });
  const output = await new Response(child.stdout).text();
  process.stdout.write(output);
  const code = await child.exited;
  if (code !== 0) {
    console.error(`voice:selftest exited ${code}; no evidence was read`);
    return 1;
  }
  const evidence = /^Evidence: (.+)$/mu.exec(output)?.[1]?.trim();
  if (!evidence) {
    console.error("No `Evidence:` line in the selftest output; no report was read");
    return 2;
  }
  const result = await validateEvidence(scene, evidence);
  return result.status === "passed" ? 0 : result.status === "failed" ? 1 : 2;
}

const USAGE = `Usage:
  bun run scripts/analysis-v2-scenes.ts list
  bun run scripts/analysis-v2-scenes.ts command <scene> [--no-build]
  bun run scripts/analysis-v2-scenes.ts run <scene> [--no-build]
  bun run scripts/analysis-v2-scenes.ts validate <scene> <evidence-dir> [--json]`;

if (import.meta.main) {
  const [command, sceneId, third, ...rest] = process.argv.slice(2);
  try {
    if (command === "list") {
      for (const scene of ANALYSIS_V2_SCENES) {
        console.log(
          `${scene.id}  ${scene.locale}  ${scene.variant}  canary "${scene.canary}"  ${scene.steps.length} lines`,
        );
      }
    } else if (command === "command" && sceneId) {
      console.log(sceneCommand(sceneById(sceneId), third === "--no-build" ? ["--no-build"] : []));
    } else if (command === "run" && sceneId) {
      process.exitCode = await runScene(sceneById(sceneId), [
        ...(third === "--no-build" ? ["--no-build"] : []),
        ...rest,
      ]);
    } else if (command === "validate" && sceneId && third) {
      const result = await validateEvidence(sceneById(sceneId), third, rest.includes("--json"));
      process.exitCode = result.status === "passed" ? 0 : result.status === "failed" ? 1 : 2;
    } else {
      console.error(USAGE);
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
