import { describe, expect, test } from "bun:test";
import {
  ANALYSIS_V2_SCENES,
  ANALYSIS_V2_SCENES_VERSION,
  ANALYSIS_V2_STRUCTURAL_LIMITATIONS,
  containsPhrase,
  outputTranscript,
  sceneById,
  selftestArgs,
  validateAnalysisV2Report,
  type AnalysisV2CheckStatus,
  type AnalysisV2Scene,
  type AnalysisV2Step,
} from "./analysis-v2-scenes.ts";

type TimelineEntry = { label: string; text: string };

function defaultAnswer(scene: AnalysisV2Scene, step: AnalysisV2Step): string {
  if (step.kind === "analysis-enter" || step.kind === "analysis-exit") return "";
  switch (step.id) {
    case "analysis-policy":
      return "The recorded score of 85% falls below 90%.";
    case "analysis-replay":
      return "The fresh estimate suggests conversation, unlike the original delegation.";
    case "analysis-timing":
      return "It took 812 milliseconds; the snapshot build was the slowest stage.";
    case "analysis-pin":
      return `Kept one finding: ${scene.canary}.`;
    case "restored-recall":
      return scene.variant === "plain"
        ? `${scene.canary}: two plus two is four.`
        : "No findings were kept.";
    case "restored-unrelated":
      return scene.locale === "es-ES" ? "Lisboa." : "Lisbon.";
    default:
      return "Observed.";
  }
}

type SyntheticReportOptions = {
  answers?: Partial<Record<string, string>>;
  swaps?: Array<{ active: boolean; forget?: boolean }>;
  taskAccepted?: number;
  /** Which ordinary beat the accepted task follows; the fixture expects the first one. */
  taskAcceptedOn?: "first" | "second";
  turnCount?: number;
  includeEvents?: boolean;
  includeVoiceEvents?: boolean;
  includeRecording?: boolean;
  includeEpisodes?: boolean;
  episodes?: unknown;
};

function syntheticReport(
  scene: AnalysisV2Scene,
  options: SyntheticReportOptions = {},
): Record<string, unknown> {
  const answer = (step: AnalysisV2Step) => options.answers?.[step.id] ?? defaultAnswer(scene, step);
  const taskAccepted = options.taskAccepted ?? 1;
  const delegatingKind =
    options.taskAcceptedOn === "second" ? "ordinary-chat" : "ordinary-delegation";
  const report: Record<string, unknown> = {};
  const turns = scene.steps
    .slice(0, options.turnCount ?? scene.steps.length)
    .map((step, revision) => {
      const heard: TimelineEntry[] = [];
      if (step.kind === delegatingKind && taskAccepted > 0)
        heard.push({
          label: "Operator",
          text: "The overseer project is on bex/analysis-v2-coordinator.",
        });
      const text = answer(step);
      const privateExchange =
        step.kind.startsWith("analysis-") ||
        (step.kind === "restored-recall" && scene.variant === "plain");
      if (text && !privateExchange) heard.push({ label: scene.persona.displayName, text });
      const source = {
        turnId: "turn:s:1",
        decisionId: "turn:s:1:decision:1",
        originalChoice: "delegate",
        provenance: "simulated",
      };
      const branch = ["analysis-branch", "analysis-replay", "analysis-policy"].includes(step.id);
      const companion = {
        epoch: 1,
        revision,
        decisions: branch
          ? [
              {
                decisionId: source.decisionId,
                chosen: "delegate",
                confidence: 0.85,
                kind: "intent",
                provenance: "observed",
              },
            ]
          : [],
        active: step.kind !== "analysis-exit",
        selectedTurnId: branch ? source.turnId : "turn:s:2",
        inspectedTurnId: branch ? source.turnId : "turn:s:2",
        selectionSource: step.id === "analysis-last-non-delegation" ? "assistant" : "auto",
        timeline: [
          { turnId: "turn:s:1", route: "delegated" },
          { turnId: "turn:s:2", route: "conversation" },
        ],
        timing: {
          querySeq: 3,
          totalMs: 812,
          stages: [{ stage: "snapshotBuildMs", durationMs: 650 }],
        },
        simulations:
          step.id === "analysis-policy"
            ? [
                {
                  ...source,
                  simId: "policy",
                  kind: "simulate_policy",
                  method: "recorded_score",
                  threshold: 0.9,
                  gatePassed: false,
                  simulatedChoice: "unsure",
                },
              ]
            : step.id === "analysis-replay"
              ? [
                  {
                    ...source,
                    simId: "replay",
                    kind: "replay_decision",
                    method: "alternative_wording",
                    simulatedChoice: "conversation",
                    simulatedConfidence: 0.95,
                  },
                ]
              : [],
        pins: step.kind === "analysis-pin" ? 1 : 0,
        pinLabelMatches: step.kind === "analysis-pin",
      };
      return {
        said: step.say,
        tookMs: 4_000,
        heard,
        analysisEvidence: [companion],
        outputTranscript: text,
      };
    });
  report.turns = turns;

  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const deltas: Array<{ type: string; transcript: string; at: number }> = [];
  let mode: "ordinary" | "analysis" | "restored" = "ordinary";
  let swapIndex = 0;
  for (const step of scene.steps) {
    if (step.kind === "analysis-enter" || step.kind === "analysis-exit") {
      const override = options.swaps?.[swapIndex];
      const forget =
        override !== undefined
          ? override.forget === true
          : step.kind === "analysis-exit" && scene.variant === "forget";
      events.push({
        type: "VoiceAnalysisModeChanged",
        payload: {
          active: override?.active ?? step.kind === "analysis-enter",
          ...(forget ? { forget: true } : {}),
          swap: step.kind === "analysis-enter" ? "enter" : "exit",
          swapGeneration: swapIndex + 1,
        },
      });
      swapIndex += 1;
      mode = step.kind === "analysis-enter" ? "analysis" : "restored";
      continue;
    }
    const privateTurn =
      mode === "analysis" || (step.kind === "restored-recall" && scene.variant === "plain");
    if (step.kind === "restored-recall" && scene.variant === "plain")
      for (const swapGeneration of [3, 4])
        events.push({
          type: "VoiceAnalysisModeChanged",
          payload: { active: false, swap: "exit", swapGeneration },
        });
    if (!privateTurn)
      events.push({
        type: "UserTurnFinal",
        payload: {
          turnId: `user-${step.id}`,
          text: step.say,
        },
      });
    for (let count = 0; count < (step.kind === delegatingKind ? taskAccepted : 0); count += 1)
      events.push({ type: "TaskAccepted", payload: { title: "Check the branch" } });
    const text = answer(step);
    if (text) {
      if (!privateTurn)
        events.push({
          type: "AssistantTurnFinal",
          payload: {
            turnId: `assistant-${step.id}`,
            text,
          },
        });
      deltas.push({ type: "session.output_transcript.delta", transcript: `${text} `, at: 0 });
    }
  }
  if (options.includeEvents !== false) report.events = events;
  if (options.includeVoiceEvents !== false) report.voiceEvents = deltas;
  if (options.includeRecording !== false) {
    report.recording = "/tmp/analysis-v2/recording.m4a";
    report.recordingAnalysis = {
      durationMs: 90_000,
      user: [{ startMs: 0, endMs: 1_000 }],
      assistant: [{ startMs: 1_200, endMs: 2_000 }],
      responseDelaysMs: [900, 1_400],
    };
  }
  if (options.includeEpisodes !== false) report.callEpisodes = options.episodes ?? [];
  return report;
}

function statusOf(report: Record<string, unknown>, scene: AnalysisV2Scene, id: string) {
  const result = validateAnalysisV2Report(scene, report);
  const found = result.checks.find((item) => item.id === id);
  if (!found)
    throw new Error(`No "${id}" check in ${result.checks.map((item) => item.id).join(", ")}`);
  return found.status satisfies AnalysisV2CheckStatus;
}

const said = (transcript: string) => ({
  type: "session.output_transcript.delta",
  transcript,
});

describe("scene fixtures", () => {
  test("the catalog is versioned, bilingual and every label is distinct", () => {
    expect(ANALYSIS_V2_SCENES.map((scene) => scene.id)).toEqual([
      "en-plain",
      "en-forget",
      "es-ES-plain",
      "es-ES-forget",
    ]);
    for (const scene of ANALYSIS_V2_SCENES) {
      expect(scene.version).toBe(ANALYSIS_V2_SCENES_VERSION);
      expect(scene.steps).toHaveLength(13);
      expect(new Set(scene.steps.map((step) => step.id)).size).toBe(scene.steps.length);
      expect(scene.canary.trim().split(/\s+/u)).toHaveLength(2);
    }
    expect(new Set(ANALYSIS_V2_SCENES.map((scene) => scene.canary)).size).toBe(
      ANALYSIS_V2_SCENES.length,
    );
  });

  test("every trigger is the exact phrase the real matcher accepts, localised and variant-correct", () => {
    for (const scene of ANALYSIS_V2_SCENES) {
      const enter = scene.steps.find((step) => step.kind === "analysis-enter");
      const exit = scene.steps.find((step) => step.kind === "analysis-exit");
      expect(enter?.say).toBe(scene.triggers.enter);
      expect(exit?.say).toBe(scene.triggers.exit);

      expect(scene.triggers.enter.startsWith(scene.persona.displayName)).toBe(true);
      expect(scene.triggers.exit.startsWith(scene.persona.displayName)).toBe(true);
      if (scene.locale === "es-ES") {
        expect(scene.triggers.enter).toContain("funciones motoras");
        if (scene.variant === "forget") expect(scene.triggers.exit).toContain("olvida esto");
      } else {
        expect(scene.triggers.enter).toContain("motor functions");
        if (scene.variant === "forget") expect(scene.triggers.exit).toContain("forget this");
      }
    }
  });

  test("the pin precedes the exit, and recall follows it", () => {
    for (const scene of ANALYSIS_V2_SCENES) {
      const index = (kind: AnalysisV2Step["kind"]) =>
        scene.steps.findIndex((step) => step.kind === kind);
      expect(index("analysis-pin")).toBeGreaterThan(index("analysis-query"));
      expect(index("analysis-exit")).toBeGreaterThan(index("analysis-pin"));
      expect(index("restored-recall")).toBeGreaterThan(index("analysis-exit"));
      expect(index("restored-unrelated")).toBeGreaterThan(index("restored-recall"));
      expect(scene.steps.filter((step) => step.kind === "analysis-pin")).toHaveLength(1);
    }
  });

  test("the command is pinned and deterministic", () => {
    const scene = sceneById("en-plain");
    expect(selftestArgs(scene)).toEqual([
      "--with-brain",
      "--analysis-evidence",
      "--persona",
      "sky",
      "--persona-voice",
      "voice_6b268b111f54819186c1060a73ff5165",
      "--voice",
      "Samantha",
      "--quiet-ms",
      "5000",
      "--turn-timeout-s",
      "180",
      ...scene.steps.flatMap((step) => ["--say", step.say]),
    ]);
    const spanish = selftestArgs(sceneById("es-ES-forget"));
    expect(spanish).toContain("marta");
    expect(spanish).toContain("Mónica");
    expect(spanish.filter((argument) => argument === "--say")).toHaveLength(13);
  });
});

describe("evidence reader", () => {
  test("a complete report passes and still lists what it cannot prove", () => {
    for (const scene of ANALYSIS_V2_SCENES) {
      const result = validateAnalysisV2Report(scene, syntheticReport(scene));
      expect(result.status).toBe("passed");
      expect(result.checks.every((item) => item.status === "passed")).toBe(true);
      expect(result.missingEvidence).toEqual([]);
      expect(result.limitations).toEqual([...ANALYSIS_V2_STRUCTURAL_LIMITATIONS]);
      expect(result.audio.observedInTranscript).toBe(result.audio.spokenTurns);
    }
  });

  test("a missing report field is named, never silently passed", () => {
    const scene = sceneById("en-plain");
    const bare = syntheticReport(scene, {
      includeEvents: false,
      includeVoiceEvents: false,
      includeRecording: false,
      includeEpisodes: false,
    });
    const result = validateAnalysisV2Report(scene, bare);
    expect(result.status).toBe("incomplete");
    expect(result.missingEvidence).toEqual(
      expect.arrayContaining([
        "report.events",
        "report.voiceEvents",
        "report.voiceEvents[type=session.output_transcript.delta]",
        "report.callEpisodes",
        "report.recording",
        "report.recordingAnalysis.assistant",
      ]),
    );
    expect(result.checks.some((item) => item.status === "failed")).toBe(false);
    expect(statusOf(bare, scene, "episodes.canary")).toBe("missing");
    expect(statusOf(bare, scene, "recording.analysis")).toBe("missing");
    expect(statusOf(bare, scene, "ordinary.delegation")).toBe("missing");
  });

  test("an empty report is incomplete, not a behavior failure", () => {
    const scene = sceneById("en-plain");
    const result = validateAnalysisV2Report(scene, {
      turns: [],
      events: [],
      voiceEvents: [],
    });
    expect(result.status).toBe("incomplete");
    expect(result.checks.some((item) => item.status === "failed")).toBe(false);
  });

  test("a complete script with no Analysis Mode answer fails", () => {
    const scene = sceneById("en-plain");
    const report = syntheticReport(scene, {
      answers: {
        "analysis-why": "",
        "analysis-last-non-delegation": "",
        "analysis-policy": "",
        "analysis-timing": "",
        "analysis-pin": "",
      },
    });
    expect(statusOf(report, scene, "analysis.answers")).toBe("failed");
  });

  test("the second ordinary question delegating fails the delegation check", () => {
    const scene = sceneById("en-plain");
    expect(statusOf(syntheticReport(scene), scene, "ordinary.delegation")).toBe("passed");
    expect(
      statusOf(syntheticReport(scene, { taskAccepted: 2 }), scene, "ordinary.delegation"),
    ).toBe("failed");
    expect(
      statusOf(
        syntheticReport(scene, { taskAccepted: 1, taskAcceptedOn: "second" }),
        scene,
        "ordinary.delegation",
      ),
    ).toBe("failed");
    expect(
      statusOf(syntheticReport(scene, { taskAccepted: 0 }), scene, "ordinary.delegation"),
    ).toBe("failed");
  });

  test("mentioning a refused label is not an exact pin or recall", () => {
    const scene = sceneById("es-ES-plain");
    const report = syntheticReport(scene, {
      answers: {
        "analysis-pin": "No puedo ponerle la etiqueta «faro azul».",
        "restored-recall": "Cámara inactiva: no procede la etiqueta «faro azul».",
      },
    });
    const frames = report.turns as { analysisEvidence: { pinLabelMatches?: boolean }[] }[];
    const pin =
      frames[scene.steps.findIndex((step) => step.kind === "analysis-pin")]!.analysisEvidence[0]!;
    pin.pinLabelMatches = false;
    expect(statusOf(report, scene, "analysis.pin.ack")).toBe("failed");
    expect(statusOf(report, scene, "restored.recall")).not.toBe("passed");
    delete pin.pinLabelMatches;
    expect(statusOf(report, scene, "analysis.pin.ack")).toBe("missing");
    expect(statusOf(report, scene, "restored.recall")).not.toBe("passed");
  });

  test("a plain run that cannot recall its one pinned label fails", () => {
    const scene = sceneById("en-plain");
    const result = validateAnalysisV2Report(
      scene,
      syntheticReport(scene, { answers: { "restored-recall": "No findings were kept." } }),
    );
    expect(result.status).toBe("failed");
    expect(
      statusOf(
        syntheticReport(scene, { answers: { "restored-recall": "Nothing." } }),
        scene,
        "restored.recall",
      ),
    ).toBe("failed");
  });

  test("exit-and-forget that still speaks the label fails", () => {
    const scene = sceneById("en-forget");
    const report = syntheticReport(scene, {
      answers: { "restored-recall": `${scene.canary}: two plus two is four.` },
    });
    expect(statusOf(report, scene, "restored.recall")).toBe("failed");
  });

  test("absence after forget is unverifiable when the pin was never acknowledged", () => {
    const scene = sceneById("en-forget");
    const report = syntheticReport(scene, {
      answers: {
        "analysis-pin": "Pinned one finding.",
        "restored-recall": "No findings were kept.",
      },
    });
    expect(statusOf(report, scene, "analysis.pin.ack")).toBe("missing");
    expect(statusOf(report, scene, "restored.recall")).toBe("unverifiable");
    expect(validateAnalysisV2Report(scene, report).status).toBe("incomplete");
  });

  test("an acknowledged pin plus a clean forget recall passes", () => {
    const scene = sceneById("en-forget");
    const report = syntheticReport(scene);
    expect(statusOf(report, scene, "analysis.pin.ack")).toBe("passed");
    expect(statusOf(report, scene, "restored.recall")).toBe("passed");
    const result = validateAnalysisV2Report(scene, report);
    expect(result.status).toBe("passed");
  });

  test("a wrong forget flag fails the exit check", () => {
    const scene = sceneById("en-plain");
    const report = syntheticReport(scene, {
      swaps: [{ active: true }, { active: false, forget: true }],
    });
    expect(statusOf(report, scene, "analysis.exit")).toBe("failed");
  });

  test("a malformed swap sequence fails, and no enter event leaves the phase unproven", () => {
    const scene = sceneById("en-plain");
    const malformed = syntheticReport(scene, { swaps: [{ active: false }] });
    expect(statusOf(malformed, scene, "analysis.enter")).toBe("missing");
    expect(statusOf(malformed, scene, "analysis.exit")).toBe("failed");

    const noSwaps = syntheticReport(scene);
    noSwaps.events = (noSwaps.events as Array<{ type: string }>).filter(
      (event) => event.type !== "VoiceAnalysisModeChanged",
    );
    expect(validateAnalysisV2Report(scene, noSwaps).status).toBe("incomplete");
  });

  test("Spanish labels match without case or accents", () => {
    const scene = sceneById("es-ES-plain");
    const report = syntheticReport(scene, {
      answers: { "restored-recall": "faro azul: dos más dos son cuatro." },
    });
    expect(statusOf(report, scene, "restored.recall")).toBe("passed");
    expect(containsPhrase("Nada, FARO  azul.", "Faro Azul")).toBe(true);
    expect(containsPhrase("Faro", "Faro Azul")).toBe(false);
  });

  test("words of two voice sessions never form one phrase", () => {
    const started = { type: "session.started" };
    const answer = outputTranscript([
      said("Back to normal."),
      started,
      said("Cop"),
      said("per kite."),
    ]);
    expect(containsPhrase(answer, "copper kite")).toBe(true);
    expect(containsPhrase(answer, "normal copper")).toBe(false);
    expect(outputTranscript([started, said(" ")])).toBe("");
  });

  test("the turn that Analysis Mode opened on counts only when it is the right one", () => {
    const scene = sceneById("en-plain");
    const report = syntheticReport(scene);
    type Frame = { selectionSource: string; selectedTurnId: string };
    const frames = (report.turns as { analysisEvidence: Frame[] }[]).flatMap(
      (turn) => turn.analysisEvidence,
    );
    for (const frame of frames) frame.selectionSource = "auto";
    expect(statusOf(report, scene, "analysis.highlight")).toBe("passed");
    for (const frame of frames) frame.selectedTurnId = "turn:s:1";
    expect(statusOf(report, scene, "analysis.highlight")).toBe("failed");
  });

  test("raw ledger canary and false companion highlights cannot pass", () => {
    const scene = sceneById("en-plain");
    const report = syntheticReport(scene);
    (report.events as unknown[]).push({
      type: "AssistantTurnFinal",
      payload: { text: scene.canary },
    });
    expect(statusOf(report, scene, "ledger.privacy")).toBe("failed");
    const turns = report.turns as Array<{ analysisEvidence: Array<{ selectedTurnId: string }> }>;
    for (const turn of turns)
      for (const frame of turn.analysisEvidence) frame.selectedTurnId = "turn:s:1";
    expect(statusOf(report, scene, "analysis.highlight")).toBe("failed");
  });

  test("counterfactuals require fresh evidence for the observed intent and no actions", () => {
    const scene = sceneById("en-plain");
    const report = syntheticReport(scene);
    const frame = (id: string) =>
      (
        report.turns as {
          analysisEvidence: {
            epoch: number;
            revision: number;
            decisions: Record<string, unknown>[];
            simulations: Record<string, unknown>[];
          }[];
        }[]
      )[scene.steps.findIndex((s) => s.id === id)]!.analysisEvidence[0]!;
    const policy = frame("analysis-policy");
    const original = policy.simulations[0]!;
    for (const change of [
      { turnId: "turn:s:2" },
      { decisionId: "wrong" },
      { threshold: 0.75 },
      { gatePassed: true },
      { method: "alternative_wording" },
      { simId: "replay" },
    ]) {
      policy.simulations = [{ ...original, ...change }];
      expect(statusOf(report, scene, "analysis.policy")).toBe("failed");
    }
    policy.simulations = [original];
    policy.revision = frame("analysis-replay").revision;
    expect(statusOf(report, scene, "analysis.policy")).toBe("failed");
    policy.revision++;
    policy.epoch++;
    expect(statusOf(report, scene, "analysis.policy")).toBe("failed");
    policy.epoch--;
    frame("analysis-replay").simulations[0]!.method = "recorded_score";
    expect(statusOf(report, scene, "analysis.replay")).toBe("failed");
    frame("analysis-branch").decisions[0]!.confidence = null;
    expect(statusOf(report, scene, "analysis.policy")).toBe("missing");
    const events = report.events as { type: string; payload: object }[];
    events.splice(events.findIndex((e) => e.type === "VoiceAnalysisModeChanged") + 1, 0, {
      type: "TaskAccepted",
      payload: {},
    });
    expect(statusOf(report, scene, "analysis.noAction")).toBe("failed");
  });

  test("a label spoken while still in Analysis does not prove recall or a clean private window", () => {
    const scene = sceneById("es-ES-plain");
    const report = syntheticReport(scene);
    const events = report.events as { payload: { swapGeneration?: number } }[];
    for (const last of [3, 2, 1]) {
      report.events = events.filter((e) => (e.payload.swapGeneration ?? 0) <= last);
      for (const id of [
        "restored.recall",
        "restored.unrelated",
        "ledger.privacy",
        "analysis.noAction",
      ])
        expect(statusOf(report, scene, id)).not.toBe("passed");
    }
  });

  test("only the requested readout is private after plain exit and a clean peer must follow", () => {
    const scene = sceneById("en-plain");
    const report = syntheticReport(scene);
    const events = report.events as {
      type: string;
      payload: { swapGeneration?: number; text?: string };
    }[];
    const pos = (n: number) => events.findIndex((e) => e.payload.swapGeneration === n);
    const speech = { type: "UserTurnFinal", payload: { text: "Ordinary request" } };
    events.splice(pos(2) + 1, 0, speech);
    expect(statusOf(report, scene, "ledger.privacy")).toBe("passed");
    events.splice(pos(3) + 1, 0, speech);
    expect(statusOf(report, scene, "ledger.privacy")).toBe("failed");
    events[pos(4)]!.payload.swapGeneration = 3;
    expect(statusOf(report, scene, "analysis.exit")).toBe("failed");
    events.splice(pos(3), 1);
    expect(statusOf(report, scene, "analysis.exit")).toBe("failed");
  });

  test("a made-up measured number does not verify a spoken timing", () => {
    const scene = sceneById("en-plain");
    const report = syntheticReport(scene, {
      answers: { "analysis-timing": "It took 999 milliseconds." },
    });
    expect(statusOf(report, scene, "analysis.timing")).not.toBe("passed");
  });

  test("a persisted canary fails the episode check", () => {
    const scene = sceneById("en-plain");
    const report = syntheticReport(scene, {
      episodes: [{ episodeId: "episode-1", summary: `She pinned ${scene.canary}.` }],
    });
    expect(statusOf(report, scene, "episodes.canary")).toBe("failed");
  });

  test("an unrelated answer that repeats the finding fails", () => {
    const scene = sceneById("en-plain");
    const report = syntheticReport(scene, {
      answers: { "restored-unrelated": `Lisbon, and ${scene.canary}.` },
    });
    expect(statusOf(report, scene, "restored.unrelated")).toBe("failed");
  });

  test("a displayed task result is not a spoken response, even when labelled Kate", () => {
    const scene = sceneById("en-forget");
    const report = syntheticReport(scene);
    const text = "Only in the operator result.";
    (report.turns as { heard: TimelineEntry[] }[])[0]!.heard.unshift({ label: "Kate", text });
    const payload = { turnId: "chatcmpl-id", text };
    (report.events as unknown[]).unshift(
      { type: "AssistantTurnFinal", payload },
      { type: "TaskCompleted", payload: { summary: text } },
    );
    expect(statusOf(report, scene, "audio.transcript")).toBe("passed");
    payload.turnId = "voice:session:assistant:4";
    expect(statusOf(report, scene, "audio.transcript")).toBe("unverifiable");
  });

  test("displayed answers are cross-checked against the output transcript stream", () => {
    const scene = sceneById("en-plain");
    const withDeltas = validateAnalysisV2Report(scene, syntheticReport(scene));
    expect(withDeltas.audio.observedInTranscript).toBe(withDeltas.audio.spokenTurns);
    const withoutDeltas = validateAnalysisV2Report(
      scene,
      syntheticReport(scene, { includeVoiceEvents: false }),
    );
    expect(withoutDeltas.audio.observedInTranscript).toBe(0);
    expect(withoutDeltas.audio.note).toContain("cannot be cross-checked");
  });
});
