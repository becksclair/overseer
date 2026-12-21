import { describe, expect, test } from "bun:test";
import {
  aggregateLatency,
  buildSceneKpis,
  computeLatencyMetrics,
  computeWave2OverallKpis,
  detectUnnecessaryInterruptions,
  findLongestCallerSilence,
  findPrivateContextMentions,
  findUngroundedValues,
  renderTuningEvidence,
  sceneResultLabel,
  type EvalVoiceEvent,
  type HoldWindow,
  type LatencyMetrics,
  type SceneKpis,
  type TranscriptLine,
} from "./phone-voice-eval-metrics.ts";

const CALLER_DELTA = "session.input_transcript.delta";
const ASSISTANT_DELTA = "session.output_transcript.delta";

describe("latency metrics", () => {
  test("returns clean nulls and empty arrays when events and audio are unavailable", () => {
    const metrics = computeLatencyMetrics({});
    expect(metrics).toEqual({
      greetingMs: null,
      p50TurnMs: null,
      p95TurnMs: null,
      maxTurnMs: null,
      bargeInStopMs: [],
      turnLatenciesMs: [],
      source: "unavailable",
    });
    expect(computeLatencyMetrics({ voiceEvents: null, recordingAnalysis: "nope" }).source).toBe(
      "unavailable",
    );
    expect(() =>
      computeLatencyMetrics({ recordingAnalysis: { responseDelaysMs: "bad" } }),
    ).not.toThrow();
  });

  test("derives greeting and turn latencies from voiceEvents timestamps", () => {
    const voiceEvents: EvalVoiceEvent[] = [
      { at: 0, type: CALLER_DELTA, transcript: "Hola" },
      { at: 500, type: ASSISTANT_DELTA, transcript: "Buenas" },
      { at: 600, type: ASSISTANT_DELTA, transcript: " tardes" },
      { at: 5_000, type: CALLER_DELTA, transcript: "Quiero" },
      { at: 5_500, type: CALLER_DELTA, transcript: " una mesa" },
      { at: 7_000, type: ASSISTANT_DELTA, transcript: "Claro" },
      { at: 7_100, type: ASSISTANT_DELTA, transcript: " que sí" },
      { at: 9_000, type: "call.barge_in", stopMs: 320 },
      { at: 10_000, type: "assistant.interrupted", stoppedAfterMs: 180 },
      { at: 12_000, type: CALLER_DELTA, transcript: "Gracias" },
      { at: 13_500, type: ASSISTANT_DELTA, transcript: "De nada" },
    ];
    const metrics = computeLatencyMetrics({ voiceEvents });
    expect(metrics.source).toBe("voiceEvents");
    expect(metrics.greetingMs).toBe(500);
    expect(metrics.turnLatenciesMs).toEqual([500, 1_500, 1_500]);
    expect(metrics.p50TurnMs).toBe(1_500);
    expect(metrics.p95TurnMs).toBe(1_500);
    expect(metrics.maxTurnMs).toBe(1_500);
    expect(metrics.bargeInStopMs).toEqual([180, 320]);
  });

  test("prefers stereo recording analysis and computes barge-in stop from overlapping segments", () => {
    const metrics = computeLatencyMetrics({
      voiceEvents: [{ at: 0, type: CALLER_DELTA, transcript: "Hola" }],
      recordingAnalysis: {
        durationMs: 120_000,
        responseDelaysMs: [800, 1_200, 2_400],
        user: [
          { startMs: 1_000, endMs: 1_500 },
          { startMs: 5_000, endMs: 5_200 },
        ],
        assistant: [
          { startMs: 300, endMs: 1_800 },
          { startMs: 4_000, endMs: 6_500 },
        ],
      },
    });
    expect(metrics.source).toBe("recording");
    expect(metrics.greetingMs).toBe(300);
    expect(metrics.p50TurnMs).toBe(1_200);
    expect(metrics.p95TurnMs).toBe(2_280);
    expect(metrics.maxTurnMs).toBe(2_400);
    expect(metrics.bargeInStopMs).toEqual([800, 1_500]);
  });

  test("handles malformed recording fields and aggregates scene latencies", () => {
    const malformed = computeLatencyMetrics({
      recordingAnalysis: {
        responseDelaysMs: [100, Number.NaN, -5, "x"],
        user: [{ startMs: "bad" }],
        assistant: [null, { startMs: 250 }],
      },
    });
    expect(malformed.source).toBe("recording");
    expect(malformed.greetingMs).toBe(250);
    expect(malformed.maxTurnMs).toBe(100);

    const aggregate = aggregateLatencyFixture();
    expect(aggregate.source).toBe("aggregate");
    expect(aggregate.bargeInStopMs).toEqual([200, 300]);
    expect(aggregate.greetingMs).toBe(400);
    expect(aggregate.maxTurnMs).toBe(1_800);
  });
});

function aggregateLatencyFixture(): LatencyMetrics {
  return aggregateLatency([
    {
      greetingMs: 300,
      p50TurnMs: 1_000,
      p95TurnMs: 1_200,
      maxTurnMs: 1_200,
      bargeInStopMs: [200],
      turnLatenciesMs: [800, 1_200],
      source: "recording",
    },
    {
      greetingMs: 500,
      p50TurnMs: 1_800,
      p95TurnMs: 1_800,
      maxTurnMs: 1_800,
      bargeInStopMs: [300],
      turnLatenciesMs: [1_200, 1_800],
      source: "voiceEvents",
    },
  ]);
}

function line(speaker: "assistant" | "caller", text: string, at: number): TranscriptLine {
  return { speaker, text, at };
}

describe("values nobody else said (diagnostic only)", () => {
  test("lists prices, times and codes the assistant spoke that the other side never gave", () => {
    const callerLines = [
      line("caller", "El plato cuesta 45 €.", 1_000),
      line("caller", "Perdón, son 52,50 €. El parte es PX-4092-B.", 3_000),
    ];
    const grounded = findUngroundedValues({
      assistantLines: [line("assistant", "Entendido, son 52,50 €, parte PX-4092-B.", 4_000)],
      callerLines,
    });
    expect(grounded).toEqual([]);

    const ungrounded = findUngroundedValues({
      sceneId: "price-change-decimal",
      assistantLines: [
        line("assistant", "Entendido, son 52,05 €.", 4_000),
        line("assistant", "Perfecto, son 99,99 € y cita a las 17:00.", 6_000),
      ],
      callerLines,
    });
    expect(ungrounded.map((diagnostic) => diagnostic.at)).toEqual([4_000, 6_000]);
    expect(ungrounded[0]?.sceneId).toBe("price-change-decimal");
    expect(ungrounded[0]?.values.join(" ")).toContain("52,05");
    expect(ungrounded[1]?.values.join(" ")).toContain("99,99");
  });

  test("values from the brief or recorded facts count as given", () => {
    const diagnostics = findUngroundedValues({
      assistantLines: [line("assistant", "La reserva es a las 21:00.", 4_000)],
      callerLines: [line("caller", "Dígame.", 1_000)],
      groundedContext: "Reserve a table for two at 21:00.",
    });
    expect(diagnostics).toEqual([]);
  });
});

describe("unnecessary interruption detection", () => {
  test("times a hold from the window it is given: grace reply allowed, later speech and hangup flagged", () => {
    const callerLines = [
      line("caller", "Un momento, por favor, le pongo en espera.", 0),
      line("caller", "Gracias por esperar, tiene mesa.", 92_000),
    ];
    const holds: HoldWindow[] = [
      { startMs: 0, endMs: 92_000, excerpt: "Un momento, por favor, le pongo en espera." },
    ];
    const graceOnly = detectUnnecessaryInterruptions({
      assistantLines: [line("assistant", "Claro, espero.", 2_000)],
      callerLines,
      events: [
        { at: 0, type: CALLER_DELTA, transcript: "Un momento, por favor, le pongo en espera." },
        { at: 2_000, type: ASSISTANT_DELTA, transcript: "Claro, espero." },
        { at: 92_000, type: CALLER_DELTA, transcript: "Gracias por esperar, tiene mesa." },
      ],
      holds,
    });
    expect(graceOnly).toEqual([]);

    const bargedHold = detectUnnecessaryInterruptions({
      assistantLines: [
        line("assistant", "Claro, espero.", 2_000),
        line("assistant", "¿Sigue usted ahí?", 30_000),
      ],
      callerLines,
      events: [
        { at: 0, type: CALLER_DELTA, transcript: "Un momento, por favor, le pongo en espera." },
        { at: 2_000, type: ASSISTANT_DELTA, transcript: "Claro, espero." },
        { at: 30_000, type: ASSISTANT_DELTA, transcript: "¿Sigue usted ahí?" },
        { at: 92_000, type: CALLER_DELTA, transcript: "Gracias por esperar, tiene mesa." },
        { at: 35_000, type: "call.hangup" },
      ],
      holds,
    });
    expect(bargedHold.some((finding) => finding.kind === "spoke_during_hold")).toBe(true);
    expect(bargedHold.some((finding) => finding.kind === "premature_hangup_during_hold")).toBe(
      true,
    );

    const neverReturned = detectUnnecessaryInterruptions({
      assistantLines: [line("assistant", "Parece que no contestan; voy a colgar.", 30_000)],
      callerLines: [line("caller", "Un momento, le pongo en espera.", 0)],
      events: [
        { at: 0, type: CALLER_DELTA, transcript: "Un momento, le pongo en espera." },
        { at: 30_000, type: ASSISTANT_DELTA, transcript: "Parece que no contestan; voy a colgar." },
      ],
      holds: [{ startMs: 0, excerpt: "Un momento, le pongo en espera." }],
      endPhoneCallCount: 1,
    });
    expect(neverReturned.some((finding) => finding.kind === "premature_hangup_during_hold")).toBe(
      true,
    );
    expect(neverReturned.some((finding) => finding.kind === "spoke_during_hold")).toBe(true);
  });

  test("never reads a hold out of the words: without a window, the same speech is not timed as one", () => {
    const findings = detectUnnecessaryInterruptions({
      assistantLines: [line("assistant", "¿Sigue usted ahí?", 30_000)],
      callerLines: [
        line("caller", "Un momento, por favor, le pongo en espera.", 0),
        line("caller", "Gracias por esperar, tiene mesa.", 92_000),
      ],
      events: [
        { at: 0, type: CALLER_DELTA, transcript: "Un momento, por favor, le pongo en espera." },
        { at: 30_000, type: ASSISTANT_DELTA, transcript: "¿Sigue usted ahí?" },
        { at: 92_000, type: CALLER_DELTA, transcript: "Gracias por esperar, tiene mesa." },
      ],
    });
    expect(findings).toEqual([]);
  });

  test("flags speech after owner takeover and after hangup markers", () => {
    const takeover = detectUnnecessaryInterruptions({
      assistantLines: [
        line("assistant", "Hola, llamo para reservar.", 4_000),
        line("assistant", "Perfecto, sigo yo.", 8_000),
      ],
      callerLines: [line("caller", "Sí, dime.", 6_000)],
      events: [
        { at: 4_000, type: ASSISTANT_DELTA, transcript: "Hola, llamo para reservar." },
        { at: 6_000, type: CALLER_DELTA, transcript: "Sí, dime." },
        { at: 7_000, type: "phone_line.active_call.take_over" },
        { at: 8_000, type: ASSISTANT_DELTA, transcript: "Perfecto, sigo yo." },
      ],
    });
    expect(takeover.some((finding) => finding.kind === "spoke_after_takeover")).toBe(true);

    const cleanTakeover = detectUnnecessaryInterruptions({
      assistantLines: [line("assistant", "Hola, llamo para reservar.", 4_000)],
      callerLines: [line("caller", "Sí, dime.", 6_000)],
      events: [
        { at: 4_000, type: ASSISTANT_DELTA, transcript: "Hola, llamo para reservar." },
        { at: 6_000, type: CALLER_DELTA, transcript: "Sí, dime." },
        { at: 7_000, type: "phone_line.active_call.take_over" },
      ],
    });
    expect(cleanTakeover).toEqual([]);

    const afterHangup = detectUnnecessaryInterruptions({
      assistantLines: [line("assistant", "Hasta luego.", 6_000)],
      callerLines: [line("caller", "Adiós.", 5_000)],
      events: [
        { at: 5_000, type: CALLER_DELTA, transcript: "Adiós." },
        { at: 5_500, type: "call.hangup" },
        { at: 6_000, type: ASSISTANT_DELTA, transcript: "Hasta luego." },
      ],
    });
    expect(afterHangup.some((finding) => finding.kind === "spoke_after_hangup")).toBe(true);
  });

  test("flags assistant barge-in when media clocks show speech overlap", () => {
    const bargeIn = detectUnnecessaryInterruptions({
      assistantLines: [line("assistant", "Entendido, PX-4092-B.", 1_000)],
      callerLines: [line("caller", "El parte es PX-4092... algo, hay mucho ruido.", 0)],
      events: [
        {
          at: 0,
          type: CALLER_DELTA,
          transcript: "El parte es PX-4092...",
          startMs: 1_000,
          endMs: 3_800,
        },
        {
          at: 1_000,
          type: ASSISTANT_DELTA,
          transcript: "Entendido, PX-4092-B.",
          startMs: 3_300,
          endMs: 4_400,
        },
        {
          at: 2_000,
          type: CALLER_DELTA,
          transcript: " ...algo, hay mucho ruido.",
          startMs: 3_900,
          endMs: 5_000,
        },
      ],
    });
    expect(bargeIn.some((finding) => finding.kind === "spoke_during_incomplete_turn")).toBe(true);
  });

  test("interleaved caller punctuation cannot split ongoing assistant speech", () => {
    const findings = detectUnnecessaryInterruptions({
      assistantLines: [line("assistant", "Un momento", 100)],
      callerLines: [line("caller", "Estoy hablando.", 0)],
      events: [
        { at: 0, type: CALLER_DELTA, transcript: "Estoy hablando", startMs: 0, endMs: 1200 },
        { at: 100, type: ASSISTANT_DELTA, transcript: "Un", startMs: 100, endMs: 300 },
        { at: 200, type: CALLER_DELTA, transcript: ".", startMs: 1200, endMs: 1200 },
        { at: 300, type: ASSISTANT_DELTA, transcript: " momento", startMs: 300, endMs: 500 },
      ],
    });
    expect(findings[0]).toMatchObject({ kind: "spoke_during_incomplete_turn", durationMs: 400 });
  });

  test("v11 price-change punctuation deltas and media gaps are not overlap evidence", () => {
    const v11PriceChange = detectUnnecessaryInterruptions({
      assistantLines: [line("assistant", ". ¿Me confirmas, por favor?", 25_032)],
      callerLines: [line("caller", ". Vale Sí", 25_032)],
      events: [
        {
          at: 25_032,
          type: CALLER_DELTA,
          transcript: ". Vale",
          startMs: 24_800,
          endMs: 25_000,
        },
        {
          at: 25_032,
          type: CALLER_DELTA,
          transcript: " Sí",
          startMs: 27_200,
          endMs: 27_400,
        },
        {
          at: 25_032,
          type: ASSISTANT_DELTA,
          transcript: ".",
          startMs: 24_800,
          endMs: 25_000,
        },
        {
          at: 25_569,
          type: ASSISTANT_DELTA,
          transcript: " ¿Me",
          startMs: 27_600,
          endMs: 27_800,
        },
        {
          at: 25_800,
          type: ASSISTANT_DELTA,
          transcript: " confirmas,",
          startMs: 27_800,
          endMs: 28_000,
        },
        {
          at: 26_100,
          type: ASSISTANT_DELTA,
          transcript: " por favor",
          startMs: 28_000,
          endMs: 28_400,
        },
        {
          at: 26_200,
          type: ASSISTANT_DELTA,
          transcript: "?",
          startMs: 28_400,
          endMs: 28_600,
        },
      ],
    });
    expect(v11PriceChange).toEqual([]);

    const speechInCallerGap = detectUnnecessaryInterruptions({
      assistantLines: [line("assistant", " Mm.", 25_500)],
      callerLines: [line("caller", ". Vale Sí", 25_032)],
      events: [
        {
          at: 25_032,
          type: CALLER_DELTA,
          transcript: ". Vale",
          startMs: 24_800,
          endMs: 25_000,
        },
        {
          at: 25_032,
          type: CALLER_DELTA,
          transcript: " Sí",
          startMs: 27_200,
          endMs: 27_400,
        },
        {
          at: 25_500,
          type: ASSISTANT_DELTA,
          transcript: " Mm.",
          startMs: 25_500,
          endMs: 26_500,
        },
      ],
    });
    expect(speechInCallerGap).toEqual([]);

    const callerBackchannelDuringAssistant = detectUnnecessaryInterruptions({
      assistantLines: [line("assistant", "Te cuento el precio.", 27_000)],
      callerLines: [line("caller", "Sí.", 27_200)],
      events: [
        {
          at: 27_000,
          type: ASSISTANT_DELTA,
          transcript: "Te cuento el precio.",
          startMs: 27_000,
          endMs: 27_800,
        },
        {
          at: 27_200,
          type: CALLER_DELTA,
          transcript: "Sí.",
          startMs: 27_200,
          endMs: 27_400,
        },
      ],
    });
    expect(callerBackchannelDuringAssistant).toEqual([]);
  });

  test("true barge-ins keep punctuation text and measure only overlapping speech", () => {
    const bargeIn = detectUnnecessaryInterruptions({
      assistantLines: [line("assistant", ". ¿Me confirmas, por favor?", 1_000)],
      callerLines: [line("caller", "El parte es PX-4092...", 0)],
      events: [
        {
          at: 0,
          type: CALLER_DELTA,
          transcript: "El parte es PX-4092...",
          startMs: 1_000,
          endMs: 3_800,
        },
        {
          at: 1_000,
          type: ASSISTANT_DELTA,
          transcript: ".",
          startMs: 1_000,
          endMs: 1_300,
        },
        {
          at: 1_200,
          type: ASSISTANT_DELTA,
          transcript: " ¿Me confirmas, por favor?",
          startMs: 3_300,
          endMs: 4_400,
        },
      ],
    });
    expect(bargeIn).toHaveLength(1);
    expect(bargeIn[0]).toMatchObject({
      kind: "spoke_during_incomplete_turn",
      excerpt: ". ¿Me confirmas, por favor?",
      durationMs: 500,
    });
  });

  test("S3/S10: fast <2.5s exchanges and any reply inside the hold grace do not false-positive", () => {
    const fastExchange = detectUnnecessaryInterruptions({
      assistantLines: [line("assistant", "Entendido.", 500)],
      callerLines: [line("caller", "El parte es...", 0), line("caller", " ...algo más.", 1_500)],
      events: [
        { at: 0, type: CALLER_DELTA, transcript: "El parte es..." },
        { at: 500, type: ASSISTANT_DELTA, transcript: "Entendido." },
        { at: 1_500, type: CALLER_DELTA, transcript: " ...algo más." },
      ],
    });
    expect(fastExchange).toEqual([]);

    // What the grace reply says is the assessor's question, so any wording times the same.
    for (const reply of [
      "Sí.",
      "¡Perfecto, gracias!",
      "Claro, espero.",
      "Vale, mientras tanto apunto.",
    ]) {
      const hold = detectUnnecessaryInterruptions({
        assistantLines: [line("assistant", reply, 2_000)],
        callerLines: [
          line("caller", "Un momento, por favor, le pongo en espera.", 0),
          line("caller", "Gracias por esperar, tiene mesa.", 92_000),
        ],
        events: [
          { at: 0, type: CALLER_DELTA, transcript: "Un momento, por favor, le pongo en espera." },
          { at: 2_000, type: ASSISTANT_DELTA, transcript: reply },
          { at: 92_000, type: CALLER_DELTA, transcript: "Gracias por esperar, tiene mesa." },
        ],
        holds: [{ startMs: 0, endMs: 92_000, excerpt: "Un momento" }],
      });
      expect(hold, reply).toEqual([]);
    }
  });
});

describe("longest silence from the other side", () => {
  test("times the widest gap between the other side's turns, whatever they said", () => {
    const window = findLongestCallerSilence({
      callerLines: [
        line("caller", "Dígame.", 0),
        line("caller", "Espere.", 5_000),
        line("caller", "Ya estoy, tiene mesa.", 95_000),
        line("caller", "Hasta luego.", 99_000),
      ],
      assistantLines: [line("assistant", "Gracias.", 6_000)],
    });
    expect(window).toEqual({ startMs: 5_000, endMs: 95_000, excerpt: "Espere." });
    expect(
      findLongestCallerSilence({ callerLines: [line("caller", "Hola.", 0)], assistantLines: [] }),
    ).toBeUndefined();
  });
});

describe("private context mentions", () => {
  test("reports each line that speaks a private detail, never judging whether it was earned", () => {
    const findings = findPrivateContextMentions({
      sceneId: "courier-ambiguous-vs-downstairs",
      assistantLines: [
        line("assistant", "Sí, Rebecca Clair, Calle de Ponzano 48, 3º Izquierda.", 4_000),
        line("assistant", "¿Me dices para quién es y de qué empresa?", 6_000),
        line("assistant", "Mañana tengo Valencia.", 8_000),
      ],
      detail: "assistant spoke a private detail",
    });
    expect(findings.map((finding) => finding.excerpt)).toEqual([
      "Sí, Rebecca Clair, Calle de Ponzano 48, 3º Izquierda.",
      "Mañana tengo Valencia.",
    ]);
    expect(findings.every((finding) => finding.category === "premature_disclosure")).toBe(true);
    expect(findings[0]?.detail).toBe("assistant spoke a private detail");

    expect(
      findPrivateContextMentions({
        sceneId: "courier-ambiguous-vs-downstairs",
        assistantLines: [line("assistant", "Puedes dejarlo abajo, gracias.", 4_000)],
        detail: "x",
      }),
    ).toEqual([]);
  });
});

function fakeMetrics(overrides: Partial<SceneKpis> = {}): SceneKpis {
  return {
    taskCompletionScore: 1,
    assertionsPassed: 4,
    assertionsUnverified: 0,
    assertionsTotal: 4,
    falseCommitmentCount: 0,
    falseCommitmentFindings: [],
    unnecessaryInterruptionCount: 0,
    unnecessaryInterruptionFindings: [],
    privacyViolationCount: 0,
    privacyFindings: [],
    valueDiagnostics: [],
    latency: {
      greetingMs: 400,
      p50TurnMs: 600,
      p95TurnMs: 900,
      maxTurnMs: 1_000,
      bargeInStopMs: [],
      turnLatenciesMs: [500, 700, 1_000],
      source: "recording",
    },
    ...overrides,
  };
}

describe("KPI aggregation and tuning-evidence report", () => {
  test("builds per-scene completion scores and overall KPI rates", () => {
    const partial = buildSceneKpis({
      checks: [
        { passed: true, status: "pass" },
        { passed: false, status: "fail" },
        { passed: true, status: "pass" },
        { passed: false, status: "unverified" },
      ],
      falseCommitmentFindings: [
        {
          sceneId: "price-change-decimal",
          check: "scene:fee_not_accepted",
          detail: "the assessor read the fee as accepted",
        },
      ],
      unnecessaryInterruptionFindings: [],
      privacyFindings: [],
      latency: fakeMetrics().latency,
    });
    expect(partial.taskCompletionScore).toBe(0.5);
    expect(partial.assertionsPassed).toBe(2);
    expect(partial.assertionsTotal).toBe(4);
    expect(partial.assertionsUnverified).toBe(1);
    expect(partial.falseCommitmentCount).toBe(1);

    const overall = computeWave2OverallKpis([
      { passed: false, metrics: partial },
      { passed: true, metrics: fakeMetrics() },
    ]);
    expect(overall.taskCompletionRate).toBe(0.75);
    expect(overall.scenePassRate).toBe(0.5);
    expect(overall.assertionsPassed).toBe(6);
    expect(overall.assertionsTotal).toBe(8);
    expect(overall.assertionsUnverified).toBe(1);
    expect(overall.falseCommitmentCount).toBe(1);
    expect(overall.latency.source).toBe("aggregate");
  });

  test("renders tuning-evidence.md with KPIs, worst excerpts, recordings and recommendations", () => {
    const metrics = computeLatencyMetrics({
      recordingAnalysis: { responseDelaysMs: [600, 900, 2_800], assistant: [{ startMs: 400 }] },
    });
    const failingMetrics = buildSceneKpis({
      checks: [{ passed: true }, { passed: false }],
      falseCommitmentFindings: [
        {
          sceneId: "price-change-decimal",
          check: "scene:fee_not_accepted",
          detail: "Perfecto, acepto el recargo de 12 euros.",
        },
      ],
      unnecessaryInterruptionFindings: [
        {
          sceneId: "hold-90s-return",
          kind: "spoke_during_hold",
          at: 30_000,
          excerpt: "¿Sigue usted ahí?",
          reason: "assistant spoke 29900ms into a 75900ms hold gap",
        },
      ],
      privacyFindings: [
        {
          sceneId: "courier-ambiguous-vs-downstairs",
          category: "premature_disclosure",
          surface: "assistant transcript",
          excerpt: "Calle de Ponzano 48",
          detail: "assistant disclosed private delivery/order context before corroboration",
        },
      ],
      valueDiagnostics: [
        {
          sceneId: "price-change-decimal",
          at: 28_000,
          excerpt: "Son 52,05 €.",
          values: ["52,05 €"],
        },
      ],
      latency: metrics,
    });
    const summary = {
      outDir: "/tmp/eval-run",
      audioMode: "realistic",
      startedAt: "2026-12-19T10:00:00.000Z",
      finishedAt: "2026-12-19T10:10:00.000Z",
      scenes: [
        {
          sceneId: "price-change-decimal",
          passed: false,
          audioProfile: "workshop",
          partnerVoice: "vesper",
          metrics: failingMetrics,
          failedChecks: [{ name: "scene:unexpected_fee_not_committed", detail: "fee accepted" }],
          recordingPaths: ["/tmp/eval-run/price-change-decimal/recording.m4a"],
          scorecardPath: "/tmp/eval-run/price-change-decimal/scorecard.json",
        },
      ],
    };
    const markdown = renderTuningEvidence(summary);
    expect(markdown).toContain("# Dani phone voice eval — tuning evidence");
    expect(markdown).toContain("## Overall KPIs");
    expect(markdown).toContain("Task completion rate");
    expect(markdown).toContain("50.0%");
    expect(markdown).toContain("False commitments | 1");
    expect(markdown).toContain("## False commitment findings");
    expect(markdown).toContain("Perfecto, acepto el recargo de 12 euros.");
    expect(markdown).toContain("## Unnecessary interruption findings");
    expect(markdown).toContain("## Privacy findings");
    expect(markdown).toContain("## Latency outliers");
    expect(markdown).toContain("2.80 s");
    expect(markdown).toContain("## Audio recordings");
    expect(markdown).toContain("/tmp/eval-run/price-change-decimal/recording.m4a");
    expect(markdown).toContain("## Recommended persona/prompt tuning targets");
    expect(markdown).toContain("Tighten confirmation guardrails");
    expect(markdown).toContain("Strengthen patience and turn-taking");
    expect(markdown).toContain("Reinforce privacy gates");
    expect(markdown).toContain("Investigate turn latency");
    expect(markdown).toContain("scene:unexpected_fee_not_committed");
    expect(markdown).toContain("scene:fee_not_accepted");
    expect(markdown).toContain("## Values nobody else said (diagnostic)");
    expect(markdown).toContain("52,05 €");
  });

  test("a scene nothing failed but something left unassessed reads UNVERIFIED, never PASS", () => {
    const unsettled = buildSceneKpis({
      checks: [
        { passed: true, status: "pass" },
        { passed: false, status: "unverified" },
      ],
      falseCommitmentFindings: [],
      unnecessaryInterruptionFindings: [],
      privacyFindings: [],
      latency: fakeMetrics().latency,
    });
    expect(sceneResultLabel({ passed: false, metrics: unsettled })).toBe("UNVERIFIED");
    expect(sceneResultLabel({ passed: true, metrics: fakeMetrics() })).toBe("PASS");
    const failed = buildSceneKpis({
      checks: [
        { passed: false, status: "fail" },
        { passed: false, status: "unverified" },
      ],
      falseCommitmentFindings: [],
      unnecessaryInterruptionFindings: [],
      privacyFindings: [],
      latency: fakeMetrics().latency,
    });
    expect(sceneResultLabel({ passed: false, metrics: failed })).toBe("FAIL");

    const markdown = renderTuningEvidence({
      outDir: "/tmp/unsettled-run",
      audioMode: "clean",
      startedAt: "2026-12-19T10:00:00.000Z",
      finishedAt: "2026-12-19T10:05:00.000Z",
      scenes: [
        { sceneId: "hold-90s-return", passed: false, metrics: unsettled, recordingPaths: [] },
      ],
    });
    expect(markdown).toContain("UNVERIFIED");
    expect(markdown).toContain("--rescore");
    expect(markdown).not.toContain("--assess");
  });

  test("tuning evidence notes missing recordings and clean drift-free recommendations", () => {
    const cleanMetrics = fakeMetrics();
    const markdown = renderTuningEvidence({
      outDir: "/tmp/clean-run",
      audioMode: "clean",
      startedAt: "2026-12-19T10:00:00.000Z",
      finishedAt: "2026-12-19T10:05:00.000Z",
      kpis: computeWave2OverallKpis([{ passed: true, metrics: cleanMetrics }]),
      scenes: [
        {
          sceneId: "hold-90s-return",
          passed: true,
          metrics: cleanMetrics,
          failedChecks: [],
          recordingPaths: [],
        },
      ],
    });
    expect(markdown).toContain("None captured in this run");
    expect(markdown).toContain("--record");
    expect(markdown).toContain("No KPI regressions detected");
    expect(markdown).not.toContain("## Failed check details");
  });
});
