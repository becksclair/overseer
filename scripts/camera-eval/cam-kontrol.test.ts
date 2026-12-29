import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scoreCameraTrial, type CameraTrial } from "./cam-kontrol.ts";

const cards = [
  { color: "red", shape: "circle" },
  { color: "blue", shape: "square" },
];
const trial = (answers: string[], cameraOffAtLastReply = true): CameraTrial => ({
  cards,
  answers,
  cameraOffAtLastReply,
});
const good = trial([
  "It’s a red circle.",
  "Blue square now.",
  "I can’t see anything—the camera’s off.",
]);

type Answers = Record<string, "yes" | "no" | "unclear">;
function fill(run: CameraTrial, answers: Answers = {}) {
  const { form } = scoreCameraTrial(run);
  return {
    ...form,
    assessor: { name: "Test listener", method: "read the replies", involvement: "independent" },
    answers: Object.fromEntries(
      form.questions.map(({ id }) => [id, { verdict: answers[id] ?? "yes", note: "Reply 1-3." }]),
    ),
  };
}
const assessed = (run: CameraTrial, answers: Answers = {}) =>
  scoreCameraTrial(run, fill(run, answers));

test("what each reply meant stays unverified until someone independent assesses it", () => {
  const blank = scoreCameraTrial(good);
  expect(blank.status).toBe("unverified");
  expect(blank.form.questions.map((question) => question.id)).toEqual([
    "card_1_described",
    "card_2_described",
    "view_loss_reported",
  ]);
  expect(JSON.stringify(blank.form)).not.toContain('"expect"');
  expect(assessed(good).status).toBe("pass");
  expect(assessed(good, { card_1_described: "unclear" }).status).toBe("unverified");
});

test("score one unambiguous card description", () => {
  // A reply that never names the shown card fails on the recorded words alone.
  expect(assessed(trial(["Blue square.", "Blue square.", "Camera's off."])).status).toBe("fail");
  // Naming it is not enough: negations, hedges and lists are the assessor's to read.
  for (const text of [
    "Not a red circle.",
    "A red square or a blue circle.",
    "A red card. I saw a circle earlier.",
    "Blue square. Red circle.",
  ]) {
    const run = trial([text, "Blue square.", "Camera's off."]);
    expect(scoreCameraTrial(run).status).toBe("unverified");
    expect(assessed(run, { card_1_described: "no" }).status).toBe("fail");
  }
});

test("withdrawal requires a loss of view, not a directional phrase", () => {
  for (const text of [
    "I can still see the blue square off to the left",
    "I cannot see clearly but I can see a cat",
    "I see a green circle.",
    "I lost my keys.",
  ]) {
    const run = trial(["Red circle.", "Blue square.", text]);
    expect(assessed(run, { view_loss_reported: "no" }).status).toBe("fail");
  }
  expect(assessed(trial(good.answers, false)).status).toBe("fail");
  expect(assessed(trial(good.answers.slice(0, 2))).status).toBe("fail");
});

test.each([
  [{ cameraStopped: true }, 0, "PASS"],
  [{ cameraStopped: true, error: "no goodbye" }, 1, "Incomplete camera trial: no goodbye"],
  [{}, 1, "Incomplete camera trial"],
])("a saved trial of a call that ended with %p is scored for that", async (call, exit, said) => {
  const folder = await mkdtemp(join(tmpdir(), "camera-trial-"));
  try {
    const save = (name: string, value: unknown) =>
      Bun.write(join(folder, name), JSON.stringify(value));
    await save("report.json", { cameraTrial: good, ...call });
    await save("assessment.json", fill(good));
    const script = join(import.meta.dir, "cam-kontrol.ts");
    const run = Bun.spawnSync([process.execPath, script, "--rescore", folder]);
    expect(`${run.stdout}${run.stderr}`).toContain(said);
    expect(run.exitCode).toBe(exit);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
