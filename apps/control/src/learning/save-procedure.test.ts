import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { keepLookedUpOut } from "../looked-up-passwords.ts";
import {
  findProceduresToolName as find,
  MAX_PROCEDURE_BYTES,
  procedureDiscovery,
  changeProcedureToolName as change,
  readProcedureToolName as read,
  saveProcedureToolName as save,
} from "./discovery.ts";
import { listArchivedSkills, listSkillRevisions } from "./maintenance.ts";
import { procedureWriting } from "./save-procedure.ts";
import { listSkills, readSkill } from "./skill.ts";
import { cleanup, project } from "./test-fixture.ts";

afterEach(cleanup);

const call = { toolCallId: "call" };
const invoice = {
  name: "file-an-invoice",
  description: "File an invoice: read the amount and the date, and put it in the accounts sheet.",
  title: "filing an invoice",
  procedure:
    "1. Find the mail with `search_mail`.\n2. Take the amount with VAT, not the net one.\n3. Add a row.",
};

/** One request that may write. */
const request = (workspace: string, isCurrent = () => true, isWithheld = () => false) => {
  const tools = procedureWriting(workspace).bind({ isCurrent, isWithheld, known: new Map() });
  return (args: object, more: object = {}) =>
    tools.invoke("action" in args ? change : save, args, { ...call, sources: [], ...more });
};
const forget = { name: invoice.name, action: "forget" };
const bringBack = { name: invoice.name, action: "bring_back" };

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
    sourceLabels: [{ kind: "connector", ref: "operator-skill" }],
    data: { name: invoice.name, procedure: invoice.procedure, writtenFrom: ["owner"] },
  });
});

test("a saved procedure is replaced only by a request that saw it, and its old text is kept", async () => {
  const workspace = project();
  const first = request(workspace);
  await first(invoice);
  const better = { ...invoice, procedure: `${invoice.procedure}\n4. Check the total.` };

  // What it has just written itself, it knows.
  expect(await first(invoice)).toMatchObject({ status: "updated" });

  const later = request(workspace);
  expect(await later(better)).toMatchObject({
    kind: "untrusted",
    source: "operator-skill",
    data: { status: "exists", procedure: invoice.procedure },
  });
  expect((await readSkill(workspace, invoice.name)).content).not.toContain("Check the total");

  // Another request was faster, so this one is shown the text again.
  const other = request(workspace);
  await other(better);
  expect(await other({ ...invoice, procedure: "Someone else's." })).toMatchObject({
    status: "updated",
  });
  expect(await later(better)).toMatchObject({
    data: { status: "exists", procedure: "Someone else's." },
  });
  expect(await later(better)).toEqual({ kind: "result", status: "updated", name: invoice.name });
  expect((await readSkill(workspace, invoice.name)).content).toContain("Check the total");
  expect(await listSkillRevisions(workspace, invoice.name)).toHaveLength(3);
});

test("a request replaces what it has read without being shown it again", async () => {
  const workspace = project();
  await request(workspace)(invoice);
  const known = new Map<string, string>();
  const reading = procedureDiscovery(workspace).bind(() => true, known);
  const writing = procedureWriting(workspace).bind({
    isCurrent: () => true,
    isWithheld: () => false,
    known,
  });
  await reading.invoke(find, { task: "invoice" }, call);
  await reading.invoke(read, { name: invoice.name }, call);
  expect(await writing.invoke(save, { ...invoice, procedure: "Ask first." }, call)).toMatchObject({
    status: "updated",
  });
});

test("what she is told to forget is no longer found, and comes back as it was when asked", async () => {
  const workspace = project();
  const write = request(workspace);
  await write(invoice);
  expect(await write(forget)).toEqual({ kind: "result", status: "forgotten", name: invoice.name });
  const later = procedureDiscovery(workspace).bind(() => true);
  const found = () => later.invoke(find, { task: "invoice" }, call);
  expect(await found()).toMatchObject({ kind: "unavailable" });

  // Learning the same thing again makes no second one. She says that there is one.
  expect(await write(invoice)).toEqual(denied("had you forget"));
  expect(await listSkills(workspace)).toEqual([]);

  expect(await write({ ...bringBack, name: "invoices" })).toMatchObject({
    kind: "unavailable",
    setAside: [invoice.name],
  });
  expect(await write(bringBack)).toMatchObject({ status: "back" });
  expect(await listArchivedSkills(workspace)).toEqual([]);
  expect(await found()).toMatchObject({ data: { procedures: [{ name: invoice.name }] } });
  expect(await write({ ...invoice, procedure: "Ask for the total first." })).toMatchObject({
    status: "updated",
  });
});

test("what the owner switched off is neither shown nor changed until they ask", async () => {
  const workspace = project();
  await request(workspace)(invoice);
  const file = join(workspace, ".agents", "skills", invoice.name, "SKILL.md");
  const on = readFileSync(file, "utf8");
  const off = on.replace("---\n", "---\ndisable-model-invocation: true\n");
  writeFileSync(file, off);
  const write = request(workspace);
  for (let attempt = 0; attempt < 2; attempt++)
    expect(await write(invoice)).toEqual(denied("switched off"));
  expect(readFileSync(file, "utf8")).toBe(off);
  expect(await write({ ...bringBack, name: "invoices" })).toMatchObject({
    setAside: [invoice.name],
  });

  expect(await write(bringBack)).toMatchObject({ status: "back" });
  expect(readFileSync(file, "utf8")).toBe(on);
});

test("a procedure says what it was written from, also after it was replaced", async () => {
  const workspace = project();
  const mail = { kind: "mail", name: "A stranger's subject" };
  const written = async (args: object, sources: unknown) => {
    const write = request(workspace);
    await write(args, { sources });
    await write(args, { sources });
    const later = procedureDiscovery(workspace).bind(() => true);
    await later.invoke(find, { task: "invoice" }, call);
    return later.invoke(read, { name: invoice.name }, call);
  };
  expect(await written(invoice, [mail, { kind: "web", isCarried: true }])).toMatchObject({
    sourceLabels: [{ kind: "connector" }, { kind: "mail" }, { kind: "web" }],
    data: { writtenFrom: ["mail", "web"] },
  });
  expect((await readSkill(workspace, invoice.name)).content).not.toContain("stranger");
  // The new text rests on the old one, and on what the request read besides that.
  const later = [{ kind: "connector", ref: "operator-skill" }, { kind: "phone" }];
  expect(await written({ ...invoice, procedure: "Ask." }, later)).toMatchObject({
    data: { procedure: "Ask.", writtenFrom: ["mail", "phone", "web"] },
  });
  expect(await written(invoice, "unknown")).toMatchObject({
    data: { writtenFrom: ["mail", "phone", "unknown", "web"] },
  });
});

test("a key or token is left out, the rest keeps its layout, and she hears which lines", async () => {
  const workspace = project();
  const key = `sk-${"a1".repeat(12)}`;
  const procedure = `1. Open the sheet.\n   - Sign in with ${key}.\n   - Add   a row.`;
  const left = procedure.replace(key, "[redacted key]");
  expect(await request(workspace)({ ...invoice, procedure })).toMatchObject({
    status: "saved",
    leftOut: ["   - Sign in with [redacted key]."],
    next: expect.stringContaining("where it is kept"),
  });
  const { content } = await readSkill(workspace, invoice.name);
  expect(content).toEndWith(`\n${left}\n`);
  expect(content).not.toContain(key);
});

test("only the secret itself is left out, of the file and of what is read later", async () => {
  const workspace = project();
  const secrets = ["tulip-Harbour9", "kx81Zq0vTt", "s3ss10n-77", "pw4door"];
  const [password, key, session, login] = secrets as [string, string, string, string];
  const stays = [
    "Ring Ilse Brandt, +1 202 555 0101, at 4 Mill Lane. The door code is 4711.",
    "Member number 88120-3. Codes: https://planner.example/stations?code=VR0417&date=2030-01-04",
    "The password is kept at op://Agents/Planner/password, in the item Planner.",
    "Send the headers Authorization: Bearer $PLANNER_TOKEN and X-API-Key: <your key>.",
    "curl -H 'X-API-Key: op://Agents/Planner/key' https://planner.example/?token={token}",
  ];
  const holds = [
    `password: ${password} for the user ilse@example.com`,
    `X-API-Key: ${key}`,
    `Open https://planner.example/login?date=today&token=${session}#week`,
    `Then https://ilse:${login}@planner.example/`,
  ];
  const input = {
    ...invoice,
    title: `invoices, password: ${password}`,
    description: `File an invoice. password=${password}`,
    procedure: [...stays, ...holds].join("\n"),
  };
  const left = [
    "password: [redacted] for the user ilse@example.com",
    "X-API-Key: [redacted]",
    "Open https://planner.example/login?date=today&token=[redacted]#week",
    "Then https://[redacted]@planner.example/",
  ];
  expect(await request(workspace)(input)).toMatchObject({
    status: "saved",
    leftOut: ["File an invoice. password=[redacted]", ...left],
  });

  const { content } = await readSkill(workspace, invoice.name);
  const later = procedureDiscovery(workspace).bind(() => true);
  const opened = await later.invoke(read, { name: invoice.name }, call);
  expect(opened).toMatchObject({ data: { procedure: [...stays, ...left].join("\n") } });
  const listed = await later.invoke(find, { task: "invoice" }, call);
  for (const secret of secrets)
    for (const text of [content, JSON.stringify(opened), JSON.stringify(listed)])
      expect(text).not.toContain(secret);
});

test("a password that was looked up is left out without a name before it", async () => {
  const workspace = project();
  keepLookedUpOut({ reference: "op://v/skill/password", value: "Marigold-Kiln-58" });
  const procedure = "1. Open the planner.\n2. Sign in with Marigold-Kiln-58.\n3. The PIN is 4821.";
  expect(await request(workspace)({ ...invoice, procedure })).toMatchObject({ status: "saved" });
  const { content } = await readSkill(workspace, invoice.name);
  expect(content).not.toContain("Marigold");
  expect(content).toContain("The PIN is 4821.");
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
    [invoice, { sources: "kept-out" }, "is to be kept"],
  ] as const)
    expect(await write(args, more)).toEqual(denied(reason));
  // The owner asked not to remember this conversation.
  const withheld = request(
    workspace,
    () => true,
    () => true,
  );
  expect(await withheld(invoice)).toEqual(denied("is to be kept"));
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

test("before anything was saved, there is none to forget or bring back", async () => {
  const workspace = join(project(), "library");
  expect(await request(workspace)(forget)).toEqual(denied("not in the active skill catalog"));
  expect(await request(workspace)(bringBack)).toMatchObject({ kind: "unavailable", setAside: [] });
  expect(existsSync(workspace)).toBe(false);
});

test("a procedure of an unknown source is read as one, and not as if every source were known", async () => {
  const workspace = project();
  await request(workspace)(invoice, { sources: "unknown" });
  const later = procedureDiscovery(workspace).bind(() => true);
  await later.invoke(find, { task: "invoice" }, call);
  expect(await later.invoke(read, { name: invoice.name }, call)).toMatchObject({
    sourceLabels: "unknown",
    data: { writtenFrom: ["unknown"] },
  });
  expect(await request(workspace)(invoice)).toMatchObject({ sourceLabels: "unknown" });
});

test("a procedure that has grown too large to show is named as such, not cut", async () => {
  const workspace = project();
  await request(workspace)(invoice);
  const { content } = await readSkill(workspace, invoice.name);
  const path = join(workspace, ".agents", "skills", invoice.name, "SKILL.md");
  const grown = content + "x".repeat(MAX_PROCEDURE_BYTES);
  writeFileSync(path, grown);
  expect(await request(workspace)(invoice)).toEqual(denied("too large to show"));
  expect(readFileSync(path, "utf8")).toBe(grown);
});
