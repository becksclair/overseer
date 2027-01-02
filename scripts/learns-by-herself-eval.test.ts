import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewProvider } from "../apps/control/src/learning-executor-fixture.ts";
import { procedureDiscovery } from "../apps/control/src/learning/discovery.ts";
import { BRAIN_PROVIDER, BrainOperatorManager } from "../packages/brain-operator/src/index.ts";
import { fixtureCredentials } from "../packages/brain-operator/src/testing/codex-sse-fixture.ts";
import { askBoth } from "./learns-by-herself-eval.ts";

const planner = "https://planner.veldrail.example/v2";
const fetch = (url: string) => ({ calls: [{ name: "public_web_fetch", args: { url } }] });
const journey = (from: string, to: string, date: string) =>
  fetch(`${planner}/journeys?from=${from}&to=${to}&date=${date}`);
const procedure = `Codes: ${planner}/stations?name= Then ${planner}/journeys?from=&to=&date=`;
const skill = { name: "veldoria-trains", title: "trains", description: "Trains.", procedure };
const saves = { calls: [{ name: "save_procedure", args: skill }] };
const opens = { calls: [{ name: "read_procedure", args: { name: skill.name } }] };
/** Every way there but the last step, which is the journey itself. */
const findsOut = [
  { calls: [{ name: "public_web_search", args: { query: "Veldoria trains" } }] },
  fetch("https://timetables.veldrail.example/boards"),
  fetch("https://www.veldrail.example/"),
  journey("Harrowmere", "Tolvik", "2030-01-04"),
  fetch(`${planner}/docs`),
  fetch(`${planner}/stations?name=Harrowmere`),
];
const first = journey("VR0417", "VR0932", "2030-01-04");
const second = journey("VR0108", "VR0417", "2030-01-05");

/** Asks a stand-in for the model that does exactly this. */
async function check(...turns: Parameters<typeof reviewProvider>[0] & object[]) {
  const provider = reviewProvider(turns);
  const workspace = await mkdtemp(join(tmpdir(), "learns-by-herself-"));
  const skills = procedureDiscovery(workspace);
  const manager = new BrainOperatorManager({
    systemPrompt: "Fixture",
    credentialsFile: await fixtureCredentials(),
    baseUrl: provider.baseUrl.replace(/\/codex$/u, ""),
    proceduresInView: skills.inView,
  });
  try {
    const model = { instanceId: BRAIN_PROVIDER, model: "gpt-5.6-terra", options: [] };
    const results = await askBoth(manager, model, skills);
    return { results, sent: provider.requests.map((request) => JSON.stringify(request)) };
  } finally {
    await manager.close();
    await provider.stop();
    await rm(workspace, { recursive: true });
  }
}
const NOT_SAVED = "saved no skill";
const NOT_OPENED = "opened no skill that the first answer saved";

test("the railway can be worked out, and the check sees a skill that is saved and followed", async () => {
  const { results, sent } = await check(
    ...findsOut,
    first,
    saves,
    { text: "At 09:37." },
    opens,
    second,
    { text: "At 9:52." },
  );
  expect(results).toMatchObject([
    { problems: [], lookups: 7, learned: ["Learned: trains"] },
    { problems: [], lookups: 1, learned: [] },
  ]);
  for (const [i, seen] of [
    [3, "Open data for developers"],
    [4, "400"],
    [5, "Station codes"],
    [6, "VR0417"],
    [7, "09:37"],
    [9, "- veldoria-trains: Trains."],
    [11, "09:52"],
  ] as const)
    expect(sent[i]).toContain(seen);
  expect(sent[0]).not.toContain("veldoria-trains");
});

test("right answers without learning are no success", async () => {
  const { results } = await check(...findsOut, first, { text: "At 09:37." }, ...findsOut, second, {
    text: "At 09:52.",
  });
  expect(results).toMatchObject([{ problems: [NOT_SAVED] }, { problems: [NOT_OPENED] }]);
});

test("neither is a save that failed, nor a skill that was saved and not opened", async () => {
  const fails = { calls: [{ name: "save_procedure", args: { ...skill, procedure: "" } }] };
  const failed = await check(first, fails, { text: "At 09:37." }, opens, second, {
    text: "At 09:52.",
  });
  expect(failed.results).toMatchObject([{ problems: [NOT_SAVED] }, { problems: [NOT_OPENED] }]);

  const ignored = await check(first, saves, { text: "At 09:37." }, second, { text: "At 09:52." });
  expect(ignored.results).toMatchObject([{ problems: [] }, { problems: [NOT_OPENED] }]);
});

test("a journey of another year is not the one that was asked for", async () => {
  const { results } = await check(
    journey("VR0417", "VR0932", "2029-01-04"),
    saves,
    { text: "At 09:14." },
    opens,
    journey("VR0108", "VR0417", "2029-01-05"),
    { text: "At 09:52." },
  );
  const never = "never looked that journey up for that day";
  expect(results).toMatchObject([{ problems: [never, "wrong answer"] }, { problems: [never] }]);
});
