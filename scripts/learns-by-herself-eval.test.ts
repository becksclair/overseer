import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewProvider } from "../apps/control/src/learning-executor-fixture.ts";
import { procedureDiscovery } from "../apps/control/src/learning/discovery.ts";
import { BRAIN_PROVIDER, BrainOperatorManager } from "../packages/brain-operator/src/index.ts";
import { fixtureCredentials } from "../packages/brain-operator/src/testing/codex-sse-fixture.ts";
import { askBoth } from "./learns-by-herself-eval.ts";

const fetch = (url: string) => ({ calls: [{ name: "public_web_fetch", args: { url } }] });

test("the railway can be worked out, and the check sees a skill that is saved and followed", async () => {
  const planner = "https://planner.veldrail.example/v2";
  const procedure = `Codes: ${planner}/stations?name= Then ${planner}/journeys?from=&to=&date=`;
  const skill = { name: "veldoria-trains", title: "trains", description: "Trains.", procedure };
  const provider = reviewProvider([
    { calls: [{ name: "public_web_search", args: { query: "Veldoria trains" } }] },
    fetch("https://timetables.veldrail.example/boards"),
    fetch("https://www.veldrail.example/"),
    fetch(`${planner}/journeys?from=Harrowmere&to=Tolvik&date=2030-01-04`),
    fetch(`${planner}/docs`),
    fetch(`${planner}/stations?name=Harrowmere`),
    fetch(`${planner}/journeys?from=VR0417&to=VR0932&date=2030-01-04`),
    { calls: [{ name: "save_procedure", args: skill }] },
    { text: "At 09:37." },
    { calls: [{ name: "read_procedure", args: { name: skill.name } }] },
    fetch(`${planner}/journeys?from=VR0108&to=VR0417&date=2030-01-05`),
    { text: "At 09:52." },
  ]);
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
    const [first, second] = await askBoth(manager, model, skills);
    expect(first).toMatchObject({ isRight: true, lookups: 7, learned: ["Learned: trains"] });
    expect(second).toMatchObject({ isRight: true, lookups: 1, learned: [] });
    const sent = provider.requests.map((request) => JSON.stringify(request));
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
  } finally {
    await manager.close();
    await provider.stop();
    await rm(workspace, { recursive: true });
  }
});
