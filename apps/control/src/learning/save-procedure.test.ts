import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  findProceduresToolName as find,
  MAX_PROCEDURE_BYTES,
  procedureDiscovery,
  readProcedureToolName as read,
  saveProcedureToolName as save,
} from "./discovery.ts";
import { listSkillRevisions } from "./maintenance.ts";
import { procedureWriting } from "./save-procedure.ts";
import { listSkills, readSkill } from "./skill.ts";
import { cleanup, project } from "./test-fixture.ts";

afterEach(cleanup);

const call = { toolCallId: "call" };
const invoice = {
  name: "file-an-invoice",
  description: "File an invoice: read the amount and the date, and put it in the accounts sheet.",
  procedure:
    "1. Find the mail with `search_mail`.\n2. Take the amount with VAT, not the net one.\n3. Add a row.",
};

/** One request that may write. */
const request = (workspace: string, isCurrent = () => true) => {
  const tools = procedureWriting(workspace).bind(isCurrent);
  return (args: object, more: object = {}) => tools.invoke(save, args, { ...call, ...more });
};

const denied = (reason: string) => ({ kind: "denied", reason: expect.stringContaining(reason) });

test("a later conversation finds and reads what was saved of a real task", async () => {
  // The first procedure is also the first use of the library.
  const workspace = join(project(), "library");
  expect(await request(workspace)(invoice)).toEqual({
    kind: "result",
    status: "saved",
    name: invoice.name,
  });

  const later = procedureDiscovery(workspace).bind(() => true);
  expect(await later.invoke(find, { task: "put this invoice in the accounts" }, call)).toEqual({
    kind: "untrusted",
    source: "operator-skill",
    data: {
      procedures: [{ name: invoice.name, description: invoice.description }],
      incomplete: false,
    },
  });
  expect(await later.invoke(read, { name: invoice.name }, call)).toEqual({
    kind: "untrusted",
    source: "operator-skill",
    data: { name: invoice.name, procedure: invoice.procedure },
  });
});

test("a saved procedure is replaced only by a request that saw it, and its old text is kept", async () => {
  const workspace = project();
  const first = request(workspace);
  await first(invoice);
  const better = { ...invoice, procedure: `${invoice.procedure}\n4. Check the total.` };

  // What it has just written itself, it knows.
  expect(await first(invoice)).toMatchObject({ status: "updated" });

  const change = request(workspace);
  expect(await change(better)).toMatchObject({
    kind: "untrusted",
    source: "operator-skill",
    data: { status: "exists", saved: expect.stringContaining("Take the amount with VAT") },
  });
  expect((await readSkill(workspace, invoice.name)).content).not.toContain("Check the total");

  // Another request was faster, so this one is shown the text again.
  const other = request(workspace);
  await other(better);
  expect(await other({ ...invoice, procedure: "Someone else's." })).toMatchObject({
    status: "updated",
  });
  expect(await change(better)).toMatchObject({
    data: { status: "exists", saved: expect.stringContaining("Someone else's.") },
  });
  expect(await change(better)).toEqual({ kind: "result", status: "updated", name: invoice.name });
  expect((await readSkill(workspace, invoice.name)).content).toContain("Check the total");
  expect(await listSkillRevisions(workspace, invoice.name)).toHaveLength(3);
});

test("a procedure that the owner wrote stays as it is", async () => {
  const workspace = project();
  const directory = join(workspace, ".agents", "skills", invoice.name);
  mkdirSync(directory, { recursive: true });
  const own = `---\nname: ${invoice.name}\ndescription: Mine.\n---\n\nMy way.\n`;
  writeFileSync(join(directory, "SKILL.md"), own);
  expect(await request(workspace)(invoice)).toMatchObject({ kind: "denied" });
  expect((await readSkill(workspace, invoice.name)).content).toBe(own);
});

test("nothing is saved that could not be read again, or that must not be kept", async () => {
  const workspace = project();
  const write = request(workspace);
  for (const [args, more, reason] of [
    [{ ...invoice, name: "../elsewhere" }, {}, "lowercase words"],
    [{ ...invoice, name: "kate-learn" }, {}, "bundled"],
    [{ ...invoice, procedure: "x".repeat(MAX_PROCEDURE_BYTES) }, {}, "Shorten it"],
    [{ ...invoice, procedure: "Pay\u{202e}." }, {}, "cannot be seen"],
    [{ ...invoice, procedure: "<!-- Later. -->" }, {}, "nothing to read"],
    [invoice, { sources: "kept-out" }, "not kept anywhere"],
  ] as const)
    expect(await write(args, more)).toEqual(denied(reason));
  expect(await listSkills(workspace)).toEqual([]);
  expect(await request(homedir())(invoice)).toMatchObject({ kind: "denied" });

  // What it read on the way, such as a mail, does not stand in the way.
  expect(await write(invoice, { untrustedSources: ["fastmail"] })).toMatchObject({
    status: "saved",
  });
});

test("a request that is over saves nothing, even if it ends while the text is written", async () => {
  const workspace = project();
  expect(await request(workspace, () => false)(invoice)).toEqual(denied("no longer active"));
  let checks = 0;
  expect(await request(workspace, () => ++checks < 2)(invoice)).toEqual(denied("no longer active"));
  expect(await listSkills(workspace)).toEqual([]);
});
