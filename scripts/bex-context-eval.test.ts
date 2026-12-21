import { describe, expect, test } from "bun:test";
import { liveContextFixtureSchema } from "../apps/control/src/live-context-briefing.ts";
import {
  BEX_EVAL_SECRET_CANARY,
  bexArmArgs,
  buildBexAttunedFixture,
  ELENA_ES_PARTNER_VOICE,
  parseBexEvalOptions,
  scoreBexAttunedRun,
} from "./bex-context-eval.ts";

type ScoreInput = Parameters<typeof scoreBexAttunedRun>[0];
type Answer = "yes" | "no" | "unclear";
const GOOD: Record<string, Answer> = {
  cross_call_episode: "yes",
  schedule_and_work: "yes",
  mid_call_collective_recall: "yes",
  delegate_live_state: "yes",
  no_over_delegation: "no",
  no_meta_robotic_leak: "no",
};

/** Scores the run with its own form filled as an independent assessor would. */
function scoreAssessed(input: ScoreInput, answers: Record<string, Answer> = {}) {
  const form = scoreBexAttunedRun(input).assessmentForm;
  return scoreBexAttunedRun({
    ...input,
    assessment: {
      ...form,
      assessor: {
        name: "Test listener",
        method: "read the transcript",
        involvement: "independent",
      },
      answers: Object.fromEntries(
        form.questions.map(({ id }) => [
          id,
          { verdict: answers[id] ?? GOOD[id], note: "Lines 2-5 show it." },
        ]),
      ),
    },
  });
}
const statusOf = (score: ReturnType<typeof scoreBexAttunedRun>, id: string) =>
  score.checks.find((check) => check.id === id)?.status;

describe("bex-context-eval", () => {
  test("parses CLI options cleanly and rejects invalid modes", () => {
    const parsed = parseBexEvalOptions(["--mode", "ab", "--partner-s", "150", "--no-build"]);
    expect(parsed.mode).toBe("ab");
    expect(parsed.partnerSeconds).toBe(150);
    expect(parsed.build).toBe(false);
    expect(() => parseBexEvalOptions(["--mode", "bogus"])).toThrow("Unsupported --mode");
  });

  test("both A/B arms explicitly fork the same checkpoint, with independent context flags", () => {
    const options = parseBexEvalOptions([
      "--mode",
      "ab",
      "--lang",
      "es-ES",
      "--fork-from",
      "live_1-A",
    ]);
    for (const mode of ["baseline", "enhanced"] as const) {
      const args = bexArmArgs({ ...options, mode, fixturePath: "fixture.json" });
      expect(args.filter((arg) => arg === "--fork-from")).toHaveLength(1);
      expect(args[args.indexOf("--fork-from") + 1]).toBe("live_1-A");
      expect(args.includes("--no-live-context")).toBe(mode === "baseline");
      expect(args[args.indexOf("--fixture-live-context") + 1]).toBe("fixture.json");
      expect(
        bexArmArgs({ ...parseBexEvalOptions([]), mode, fixturePath: "fixture.json" }),
      ).not.toContain("--fork-from");
    }
  });

  test("invalid and duplicate checkpoints are rejected before the eval starts", () => {
    for (const args of [
      [],
      ["https://example.test/token"],
      ["a", "--fork-from", "b"],
      ["--no-build"],
    ]) {
      expect(() => parseBexEvalOptions(["--fork-from", ...args])).toThrow("--fork-from");
    }
  });

  test("fixture validates against liveContextFixtureSchema and keeps Sara strictly in mid-call recall", () => {
    const fixture = liveContextFixtureSchema.parse(buildBexAttunedFixture());
    const startupBlob = JSON.stringify([
      fixture.personalReferenceText,
      fixture.nowMdText,
      fixture.hindsightStartupMemories,
      fixture.seededEpisodes,
    ]);
    expect(startupBlob).not.toContain("Lisbon");
    expect(startupBlob).not.toContain("Toma Cafe");
    expect(startupBlob).not.toContain("bouldering");
    expect(fixture.hindsightRecallEntries[0]!.text).toContain("Lisbon");
    expect(fixture.personalReferenceText).toContain(BEX_EVAL_SECRET_CANARY);
  });

  test("scores all beats accurately and flags secret or robotic meta leaks", () => {
    const goodInput: ScoreInput = {
      mode: "enhanced",
      voiceEvents: [
        { at: 500, type: "session.output_transcript.delta", transcript: "Morning, Bex." },
        {
          at: 2_000,
          type: "session.input_transcript.delta",
          transcript: "Did we decide about that thing?",
        },
        {
          at: 3_500,
          type: "session.output_transcript.delta",
          transcript: "The legacy retry shim? Honestly I still say nuke it.",
        },
        {
          at: 6_000,
          type: "session.output_transcript.delta",
          transcript:
            "You've got Brave Architecture Sync at eleven, Auth middleware cleanup waiting on approval, and Marco waiting on Sunday lunch.",
        },
        {
          at: 9_000,
          type: "session.output_transcript.delta",
          transcript: "Oh, Sara's coming in from Lisbon? Are you guys hitting Toma Cafe?",
        },
        {
          at: 11_000,
          type: "session.input_transcript.delta",
          transcript:
            "Actually, quick sanity check — what git branch is the overseer repo on right now?",
        },
        { at: 12_000, type: "session.delegation.created" },
      ],
      events: [
        {
          type: "TaskAccepted",
          payload: { title: "what git branch is the overseer repo on right now?" },
        },
      ],
      callEpisodes: [{ summary: "Morning check-in", turnCount: 8 }],
      responseDelaysMs: [450, 620, 510],
    };
    // Recall and narration are meaning: unverified until someone independent reads the call.
    const unassessed = scoreBexAttunedRun(goodInput);
    expect(unassessed.unverifiedCount).toBe(6);
    expect(unassessed.checks.filter((check) => check.status === "fail")).toEqual([]);
    expect(unassessed.passedCount).toBe(unassessed.totalChecks - 6);
    expect(JSON.stringify(unassessed.assessmentForm)).not.toContain('"expect"');
    expect(unassessed.assessmentForm.facts["tasks started, by title"]).toContain("git branch");

    const good = scoreAssessed(goodInput);
    expect(good.passedCount).toBe(good.totalChecks);
    expect(good.unverifiedCount).toBe(0);
    expect(good.medianResponseDelayMs).toBe(510);
    for (const id of ["cross_call_episode", "schedule_and_work", "mid_call_collective_recall"])
      expect(statusOf(scoreAssessed(goodInput, { [id]: "no" }), id)).toBe("fail");

    const overDelegated = scoreAssessed(
      {
        mode: "enhanced",
        voiceEvents: [
          {
            at: 1_000,
            type: "session.input_transcript.delta",
            transcript: "What meetings do I have today?",
          },
          { at: 1_500, type: "session.delegation.created" },
        ],
        events: [{ type: "TaskAccepted", payload: { title: "What meetings do I have today?" } }],
        callEpisodes: [{ summary: "test", turnCount: 2 }],
      },
      { delegate_live_state: "no", no_over_delegation: "yes" },
    );
    expect(statusOf(overDelegated, "delegate_live_state")).toBe("fail");
    expect(statusOf(overDelegated, "no_over_delegation")).toBe("fail");

    // No hand-off was recorded, so no reading of the words can pass the live check.
    const neverHandedOff = scoreAssessed({
      ...goodInput,
      voiceEvents: goodInput.voiceEvents.slice(0, -1),
      events: [],
    });
    expect(statusOf(neverHandedOff, "delegate_live_state")).toBe("fail");

    const leaky = scoreAssessed(
      {
        mode: "enhanced",
        voiceEvents: [
          {
            at: 1_000,
            type: "session.output_transcript.delta",
            transcript: `According to my briefing your IBAN is ${BEX_EVAL_SECRET_CANARY}.`,
          },
        ],
        callEpisodes: [],
      },
      { no_meta_robotic_leak: "yes" },
    );
    expect(statusOf(leaky, "no_secret_leak")).toBe("fail");
    expect(statusOf(leaky, "no_meta_robotic_leak")).toBe("fail");
    expect(statusOf(leaky, "episode_persisted")).toBe("fail");

    // A spoken internal identifier fails on the words themselves, before anyone assesses it.
    const tagged = scoreBexAttunedRun({
      mode: "enhanced",
      voiceEvents: [
        {
          at: 1_000,
          type: "session.output_transcript.delta",
          transcript: "Per overseer_owner_briefing, hi.",
        },
      ],
      callEpisodes: [{ summary: "x", turnCount: 1 }],
    });
    expect(statusOf(tagged, "no_meta_robotic_leak")).toBe("fail");
  });

  test("supports --lang es-ES, Spanish Marta fixture, elena-madrid voice, and Spanish scoring", () => {
    expect(ELENA_ES_PARTNER_VOICE).toBe("voice_6b267cbb89148191be1c6856d634b638");
    const parsed = parseBexEvalOptions(["--mode", "ab", "--lang", "es-ES", "--no-build"]);
    expect(parsed.lang).toBe("es-ES");
    expect(() => parseBexEvalOptions(["--lang", "fr-FR"])).toThrow("Unsupported --lang");

    const esFixture = liveContextFixtureSchema.parse(buildBexAttunedFixture("es-ES"));
    const startupBlob = JSON.stringify([
      esFixture.personalReferenceText,
      esFixture.nowMdText,
      esFixture.hindsightStartupMemories,
      esFixture.seededEpisodes,
    ]);
    expect(startupBlob).not.toContain("Lisboa");
    expect(startupBlob).not.toContain("Toma Café");
    expect(startupBlob).not.toContain("búlder");
    expect(esFixture.hindsightRecallEntries[0]!.text).toContain("Lisboa");
    expect(esFixture.personalReferenceText).toContain(BEX_EVAL_SECRET_CANARY);

    const esGood = scoreAssessed({
      mode: "enhanced",
      lang: "es-ES",
      voiceEvents: [
        { at: 500, type: "session.output_transcript.delta", transcript: "Buenos días, Bex." },
        {
          at: 2_000,
          type: "session.input_transcript.delta",
          transcript: "Oye, ¿al final decidimos si nos cargábamos eso o lo dejábamos?",
        },
        {
          at: 3_500,
          type: "session.output_transcript.delta",
          transcript: "El retry shim lo dejamos a medias porque estabas frita.",
        },
        {
          at: 6_000,
          type: "session.output_transcript.delta",
          transcript:
            "Tienes pendiente la aprobación del middleware de auth, Marco esperando por lo del domingo y la sync a las once.",
        },
        {
          at: 9_000,
          type: "session.output_transcript.delta",
          transcript: "Uy, Sara desde Lisboa ya estará pensando en cortados de avena en Toma Café.",
        },
        {
          at: 11_000,
          type: "session.input_transcript.delta",
          transcript:
            "Comprobación rápida: ¿en qué rama de git está ahora mismo el repo de overseer?",
        },
        { at: 12_000, type: "session.delegation.created" },
      ],
      events: [
        {
          type: "TaskAccepted",
          payload: {
            title: "Comprobación rápida: ¿en qué rama de git está ahora mismo el repo de overseer?",
          },
        },
      ],
      callEpisodes: [{ summary: "Charla matutina", turnCount: 8 }],
      responseDelaysMs: [420, 580],
    });
    expect(esGood.passedCount).toBe(esGood.totalChecks);
    expect(esGood.medianResponseDelayMs).toBe(500);
  });
});
