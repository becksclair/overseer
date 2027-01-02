import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { learnedSkillsSchema } from "@overseer/protocol";
import { Ledger } from "../ledger.ts";
import { createControlService } from "../service.ts";
import { procedureDiscovery } from "./discovery.ts";
import { learnedSkills } from "./learned-skills.ts";
import { procedureWriting } from "./save-procedure.ts";
import { skillUses } from "./skill-uses.ts";
import { readSkill } from "./skill.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const trains = {
  name: "italian-trains",
  title: "train times in Italy",
  description: "Look a train in Italy up.",
  procedure: "1. Ask the planner by station code.",
};

/** A library in which she saved one skill, from a web page. */
async function library() {
  const workspace = mkdtempSync(join(tmpdir(), "overseer-skills-"));
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
  const hers = procedureWriting(workspace).bind({
    isCurrent: () => true,
    isWithheld: () => false,
    known: new Map(),
  });
  await hers.invoke("save_procedure", trains, { toolCallId: "save", sources: [{ kind: "web" }] });
  return { workspace, hers };
}

test("the list says what each skill is, and how often a request opened it", async () => {
  const { workspace } = await library();
  const open = (countsUses: boolean) =>
    procedureDiscovery(workspace, { countsUses })
      .bind(() => true)
      .invoke("read_procedure", { name: trains.name }, { toolCallId: "read" });
  const first = await learnedSkills(workspace).list();
  const [before] = first.skills;
  // Nothing says since when, so nobody takes this for a skill that was never of use.
  expect(first).not.toHaveProperty("countedSince");
  expect(before).toMatchObject({ ...trains, uses: 0, isSetAside: false });
  expect(before).not.toHaveProperty("lastUsedAt");

  // The review looks through them without counting.
  await open(false);
  const uses = skillUses(workspace);
  await Promise.all([uses.add(trains.name, "2027-01-01T08:00:00.000Z"), uses.add(trains.name)]);
  await open(true);
  expect(await learnedSkills(workspace).list()).toMatchObject({
    skills: [{ uses: 3, lastUsedAt: expect.any(String) }],
    countedSince: "2027-01-01T08:00:00.000Z",
  });
});

test("the owner corrects a skill, sets it aside and brings it back in the app", async () => {
  const { workspace, hers } = await library();
  const ledger = new Ledger(":memory:");
  const service = createControlService({
    ledger,
    authenticate: () => true,
    procedureDiscovery: procedureDiscovery(workspace),
  });
  cleanups.push(
    () => ledger.close(),
    () => service.close(),
  );
  const ask = async (change?: object) => {
    const url = `http://127.0.0.1:${service.server.port}/v1/settings/learned-skills`;
    const response = await fetch(url, change && { method: "PUT", body: JSON.stringify(change) });
    expect(response.status).toBe(200);
    return learnedSkillsSchema.parse(await response.json());
  };
  const { name } = trains;
  const first = (await ask()).skills[0]!;

  const edit = { action: "edit", ...trains, procedure: "1. Call the station.", title: "trains" };
  const edited = await ask({ ...edit, version: first.version });
  expect(edited).toMatchObject({
    skills: [{ title: "trains", procedure: "1. Call the station." }],
  });
  expect((await readSkill(workspace, name)).content).toContain("- web");

  // Neither side writes over what the other has changed since.
  expect(await ask({ ...edit, version: first.version, title: "old" })).toMatchObject({
    refused: "stale",
    skills: [{ title: "trains" }],
  });
  expect(
    await hers.invoke("save_procedure", trains, { toolCallId: "again", sources: [] }),
  ).toMatchObject({ data: { status: "exists" } });
  const { version } = edited.skills[0]!;
  const long = "word ".repeat(4_000);
  expect((await ask({ ...edit, version, procedure: long })).refused).toBe("too-long");

  const aside = await ask({ action: "set-aside", name, version });
  expect(aside.skills).toMatchObject([{ name, isSetAside: true }]);
  expect(procedureDiscovery(workspace).list()).toEqual([]);
  const back = await ask({ action: "bring-back", name });
  expect(back.skills).toMatchObject([{ name, isSetAside: false, title: "trains" }]);
  expect(back).not.toHaveProperty("refused");
});
