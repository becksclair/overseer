import { describe, expect, test } from "bun:test";
import { clipQuestionsSchema } from "../../packages/camera-vision/src/questions.ts";
import {
  cueAssessment,
  cueEvent,
  partnerScript,
  type CuePrompt,
  type ScriptTiming,
} from "./partner-script.ts";

const PASTA = "Where did I put the pasta?";
const EGGS = "How many eggs are on the counter?";

const question = (id: string, text: string, fromMs: number, toMs: number) => ({
  id,
  text,
  askWindow: { fromMs, toMs },
});

/** Runs the pacer in 250 ms polls, saying each piece when its time comes. */
function play(
  script: ReturnType<typeof partnerScript>,
  toMs: number,
  speech: Array<[number, string]> = [],
  onCue: (prompt: CuePrompt, atMs: number) => void = () => {},
) {
  const cues: Array<[number, string, number]> = [];
  const waiting = speech.toSorted((a, b) => a[0] - b[0]);
  for (let now = 0; now <= toMs; now += 250) {
    const said = [];
    while (waiting[0] && waiting[0][0] <= now) {
      const [atMs, text] = waiting.shift()!;
      said.push({ atMs, text });
    }
    const prompt = script.advance(now, said);
    if (!prompt) continue;
    cues.push([now, prompt.id, prompt.attempt]);
    onCue(prompt, now);
  }
  return cues;
}

/** A caller who says `line` for each cue it is given, in word-sized deltas. */
function answering(
  script: ReturnType<typeof partnerScript>,
  toMs: number,
  line: (prompt: CuePrompt) => string | undefined,
  afterMs = 1_000,
) {
  const waiting: Array<{ atMs: number; text: string }> = [];
  const cues: Array<[number, string, number]> = [];
  for (let now = 0; now <= toMs; now += 250) {
    const said = [];
    while (waiting[0] && waiting[0].atMs <= now) said.push(waiting.shift()!);
    const prompt = script.advance(now, said);
    if (!prompt) continue;
    cues.push([now, prompt.id, prompt.attempt]);
    const text = line(prompt);
    for (const [i, word] of (text?.split(/(?= )/u) ?? []).entries())
      waiting.push({ atMs: now + afterMs + i * 250, text: word });
  }
  return cues;
}

const receipt = (script: ReturnType<typeof partnerScript>, id: string) =>
  script.receipts().cues.find((cue) => cue.id === id)!;

describe("partnerScript", () => {
  test("gives a question when its window opens and records when it was asked", () => {
    const script = partnerScript({ questions: [question("pasta", PASTA, 5_000, 30_000)] });
    const cues = answering(script, 40_000, () => "Hey Kate, where did the pasta go?");
    expect(cues).toEqual([[5_000, "pasta", 1]]);
    expect(receipt(script, "pasta")).toMatchObject({
      status: "spoken",
      promptedAtMs: [5_000],
      firstWordAtMs: 6_000,
      lastWordAtMs: 7_500,
      heard: "Hey Kate, where did the pasta go?",
    });
    expect(script.finished).toBe(true);
  });

  test("leaves time for an answer before the next question, one at a time", () => {
    const script = partnerScript({
      questions: [question("pasta", PASTA, 2_000, 30_000), question("eggs", EGGS, 2_000, 60_000)],
    });
    const cues = answering(script, 60_000, ({ text }) => text);
    expect(cues.map(([, id]) => id)).toEqual(["pasta", "eggs"]);
    const lastWord = receipt(script, "pasta").lastWordAtMs!;
    expect(cues[1]![0]).toBeGreaterThanOrEqual(lastWord + 8_000);
    expect(receipt(script, "eggs").status).toBe("spoken");
  });

  test("asks the question whose window closes first", () => {
    const script = partnerScript({
      questions: [question("pasta", PASTA, 2_000, 60_000), question("eggs", EGGS, 2_000, 30_000)],
    });
    expect(answering(script, 60_000, ({ text }) => text).map(([, id]) => id)).toEqual([
      "eggs",
      "pasta",
    ]);
  });

  test("repeats an unspoken cue once inside its window, then records it as missed", () => {
    const script = partnerScript({ questions: [question("pasta", PASTA, 1_000, 40_000)] });
    expect(play(script, 50_000)).toEqual([
      [1_000, "pasta", 1],
      [13_000, "pasta", 2],
    ]);
    expect(receipt(script, "pasta")).toMatchObject({
      status: "missed",
      reason: "not-said",
      promptedAtMs: [1_000, 13_000],
      firstWordAtMs: null,
    });
  });

  test("does not repeat a cue too late to be said", () => {
    const script = partnerScript({ questions: [question("pasta", PASTA, 1_000, 14_000)] });
    expect(play(script, 30_000)).toEqual([[1_000, "pasta", 1]]);
    expect(receipt(script, "pasta").status).toBe("missed");
  });

  test("never asks late: a window that closed while another cue was out is missed", () => {
    const script = partnerScript({
      questions: [question("pasta", PASTA, 1_000, 20_000), question("eggs", EGGS, 1_000, 22_000)],
    });
    const cues = play(script, 40_000);
    expect(cues.every(([, id]) => id === "pasta")).toBe(true);
    expect(receipt(script, "eggs")).toMatchObject({
      status: "missed",
      reason: "never-prompted",
      promptedAtMs: [],
    });
  });

  test("keeps a question said after its window as missed, with the late words", () => {
    const script = partnerScript({ questions: [question("pasta", PASTA, 1_000, 10_000)] });
    play(script, 30_000, [[11_000, "Where did I put the pasta?"]]);
    expect(receipt(script, "pasta")).toMatchObject({ status: "missed", firstWordAtMs: null });
    expect(script.receipts().unprompted).toEqual([
      { firstWordAtMs: 11_000, lastWordAtMs: 11_000, text: PASTA },
    ]);
    // Missed is missed: no assessment can turn it into an asked question.
    expect(cueAssessment(script.receipts()).verdicts).toMatchObject([
      { id: "pasta", status: "fail" },
    ]);
  });

  test("counts a question begun inside its window that finishes after it", () => {
    const script = partnerScript({ questions: [question("pasta", PASTA, 1_000, 10_000)] });
    play(script, 30_000, [
      [9_500, "Where did I put"],
      [10_800, " the pasta?"],
    ]);
    expect(receipt(script, "pasta")).toMatchObject({
      status: "spoken",
      firstWordAtMs: 9_500,
      lastWordAtMs: 10_800,
    });
  });

  test("files what came after a cue by timing and leaves whether it was the question to an assessor", () => {
    const script = partnerScript({ questions: [question("pasta", PASTA, 1_000, 60_000)] });
    play(script, 30_000, [
      [2_000, "This pasta smells amazing."],
      [5_000, " How was your day?"],
      [12_000, " Where did I put the pasta?"],
    ]);
    // The words are never read here: the first sentence after the cue is filed under it.
    expect(receipt(script, "pasta")).toMatchObject({
      status: "spoken",
      firstWordAtMs: 2_000,
      heard: "This pasta smells amazing.",
    });
    expect(script.receipts().unprompted.map(({ text }) => text)).toEqual([
      "How was your day?",
      "Where did I put the pasta?",
    ]);

    const receipts = script.receipts();
    const { form, verdicts } = cueAssessment(receipts);
    expect(verdicts).toMatchObject([{ id: "pasta", status: "unverified" }]);
    expect(JSON.stringify(form)).not.toContain('"expect"');
    expect(form.transcript.map(({ text }) => text)).toEqual([
      "This pasta smells amazing.",
      "How was your day?",
      "Where did I put the pasta?",
    ]);
    const filled = (verdict: "yes" | "no") => ({
      ...form,
      assessor: { name: "Test listener", method: "read the lines", involvement: "independent" },
      answers: { asked_pasta: { verdict, note: "Line 1 is a remark, not a question." } },
    });
    expect(cueAssessment(receipts, filled("no")).verdicts[0]!.status).toBe("fail");
    expect(cueAssessment(receipts, filled("yes")).verdicts[0]!.status).toBe("pass");
  });

  test("starts small talk only when no question is near, and records it", () => {
    const script = partnerScript({
      questions: [question("pasta", PASTA, 30_000, 60_000)],
      beats: [
        { id: "hungry", window: { fromMs: 2_000, toMs: 20_000 }, direction: "say you're starving" },
        { id: "day", window: { fromMs: 26_000, toMs: 50_000 }, direction: "ask about her day" },
      ],
    });
    const cues = answering(script, 80_000, ({ type, text }) =>
      type === "question" ? text : "Man, I am starving.",
    );
    expect(cues.map(([, id]) => id)).toEqual(["hungry", "pasta", "day"]);
    expect(receipt(script, "hungry")).toMatchObject({
      status: "spoken",
      heard: "Man, I am starving.",
    });
    expect(receipt(script, "pasta").status).toBe("spoken");
  });

  test("leaves no cue without an outcome when the call ends early", () => {
    const script = partnerScript({
      questions: [question("pasta", PASTA, 1_000, 60_000), question("eggs", EGGS, 90_000, 99_000)],
    });
    play(script, 3_000);
    script.finish(3_000);
    expect(script.receipts().cues.map(({ status, reason }) => [status, reason])).toEqual([
      ["missed", "call-ended"],
      ["missed", "call-ended"],
    ]);
    expect(script.finished).toBe(true);
  });

  test("tells the caller nothing from the answer key", () => {
    const secrets = ["cupboard-secret", "shelf-secret", "drawer-secret", "evidence-secret"];
    const clip = clipQuestionsSchema.parse({
      version: 1,
      clipId: "kitchen",
      durationMs: 120_000,
      questions: [
        {
          id: "pasta",
          kind: "where-now",
          text: PASTA,
          askAtMs: 5_000,
          askWindow: { fromMs: 2_000, toMs: 60_000 },
          truths: [
            {
              fromMs: 0,
              toMs: 120_000,
              answer: secrets[0],
              mustConvey: [secrets[1]],
              wrong: [secrets[2]],
              evidence: [{ atMs: 1_000, shows: secrets[3] }],
            },
          ],
        },
      ],
    });
    const script = partnerScript({
      questions: clip.questions,
      beats: [
        { id: "day", window: { fromMs: 20_000, toMs: 90_000 }, direction: "ask about her day" },
      ],
    });
    const events: ReturnType<typeof cueEvent>[] = [];
    play(script, 120_000, [], (prompt) => events.push(cueEvent(prompt)));
    expect(events.length).toBeGreaterThan(2);
    const sent = JSON.stringify(events);
    for (const secret of secrets) expect(sent).not.toContain(secret);
    expect(events[0]).toEqual({
      type: "session.instructions.append",
      event_id: "partner_pasta_1",
      delegation_id: null,
      content: `[note] Ask Kate now, in your own words, once: "${PASTA}"`,
    });
    // Nor do the receipts carry it onwards.
    for (const secret of secrets) expect(JSON.stringify(script.receipts())).not.toContain(secret);
  });

  test("rejects repeated cue ids", () => {
    const questions = [question("a", PASTA, 0, 1), question("a", EGGS, 0, 1)];
    expect(() => partnerScript({ questions })).toThrow("repeat");
  });

  test("takes other timings", () => {
    const timing: Partial<ScriptTiming> = { repeatMs: 2_000 };
    const script = partnerScript({ questions: [question("pasta", PASTA, 0, 30_000)] }, timing);
    expect(play(script, 6_000).map(([atMs]) => atMs)).toEqual([0, 2_000]);
  });
});
