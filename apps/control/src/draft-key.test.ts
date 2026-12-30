/** Whoever has the key of a draft can send it, so only the worker that saved it gets it. */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { openDiagnostics } from "./diagnostics.ts";
import { CARDS, startTypedWork, write, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

const text = "Keyed the lamp is ready on Friday";
const save = `const draft = await tools.messenger.save_draft({ text: ${JSON.stringify(text)} });
store("draft", draft); return draft.proof;`;

type Ran = { data: { ok: boolean; value: unknown } };
type Invoke = (name: string, args: unknown, signal?: AbortSignal) => Promise<Ran>;

function startLog() {
  const dir = mkdtempSync(join(tmpdir(), "overseer-draft-key-"));
  const log = openDiagnostics({
    ledgerPath: join(dir, "ledger.sqlite"),
    environment: { OVERSEER_DIAGNOSTICS: "1" },
    macApp: false,
    version: "1.0.0",
  })!;
  return {
    async read() {
      await log.flushed();
      const files = join(dir, "diagnostics");
      return readdirSync(files)
        .map((name) => readFileSync(join(files, name), "utf8"))
        .join("");
    },
    async [Symbol.asyncDispose]() {
      await log.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A worker that does these in turn, one for each job it is given. */
async function startWorker(...jobs: ((invoke: Invoke, offered: string[]) => Promise<unknown>)[]) {
  const work = await startTypedWork();
  const owner = await work.owner("desk", undefined, { ...CARDS, chatApprovalCards: 1 });
  const given: string[] = [];
  work.helpWith(async (tools, job) => {
    given.push(job);
    let calls = 0;
    await jobs[given.length - 1]!(
      (name, args, signal) =>
        tools.invoke(name, args, {
          toolCallId: `${given.length}-${++calls}`,
          ...(signal && { signal }),
        }) as Promise<Ran>,
      tools.tools.map(({ name }) => name),
    );
    return "Done.";
  });
  await owner.say("first", "Write to Nora.", [], [write(text), "answers"]);
  const { agentId } = work.ledger.subagents.listForSession("desk")[0]!;
  const goOn = (): Step[] => [
    ["send_input", { target: agentId, message: "Go on.", interrupt: true }],
    "answers",
  ];
  return { work, owner, given, agentId, goOn };
}

test("the key of a draft is in no log and in nothing that others read of its worker", async () => {
  await using log = startLog();
  let key = "";
  let offered: string[] = [];
  let taken: Ran | undefined;
  const { work, owner, given, agentId, goOn } = await startWorker(
    async (invoke) => {
      key = (await invoke("codemode", { code: save })).data.value as string;
      const look = `({ text: ${JSON.stringify(text)}, proof: "${key}" });`;
      const begins = "await tools.messenger.show_message";
      // Without its key left out before the cut, this one would end in the middle of it.
      const filler = `/* ${"-".repeat(390 - begins.length - look.indexOf(key))} */`;
      await invoke("codemode", { code: `${filler}${begins}${look}` });
      await invoke("codemode", { code: `throw new Error("${key} does not fit");` });
    },
    async (invoke, tools) => {
      offered = tools;
      taken = await invoke("withdraw_draft", { app: "messenger", id: text });
    },
  );
  expect(key).toStartWith("key-");
  await owner.say("second", "Leave it.", [], goOn());

  const left = { app: "messenger", id: text, canWithdraw: true };
  expect(given[1]).toContain(JSON.stringify([left]));
  expect(offered).toContain("withdraw_draft");
  expect(taken?.data.ok).toBe(true);
  expect(work.notes).toEqual([`save_draft ${text}`, `cancel ${text}`]);

  const { subagents } = work.ledger;
  const events = JSON.stringify(subagents.listEvents(agentId));
  const seen = JSON.stringify(work.coordinator.inspectSubagent("desk", agentId));
  const logged = await log.read();
  for (const kept of [
    given[1]!,
    events,
    seen,
    logged,
    JSON.stringify(subagents.getScratchpad(agentId)),
  ])
    for (const part of [key, key.slice(0, 12)]) expect(kept).not.toContain(part);
  // What else a script says is still there to find a fault with.
  for (const kept of [events, seen, logged]) {
    expect(kept).toContain("tools.messenger.save_draft({ text:");
    expect(kept).toContain("[redacted] does not fit");
  }
});

test("a draft that is gone or was never listed cannot be withdrawn by name", async () => {
  const answers: unknown[] = [];
  const { work, owner, goOn } = await startWorker(
    (invoke) => invoke("codemode", { code: save }),
    async (invoke) => {
      for (const id of ["Another one", text, text])
        answers.push(await invoke("withdraw_draft", { app: "messenger", id }));
    },
  );
  await owner.say("second", "Leave it.", [], goOn());
  expect(answers).toMatchObject([{ kind: "denied" }, { data: { ok: true } }, { kind: "denied" }]);
  expect(work.notes).toEqual([`save_draft ${text}`, `cancel ${text}`]);
});

test("a call that was cut off is listed without the key that it names", async () => {
  let key = "";
  const { work, owner, given, goOn } = await startWorker(
    async (invoke) => {
      key = (await invoke("codemode", { code: save })).data.value as string;
    },
    async (invoke) => {
      const cancel = JSON.stringify({ text, proof: key, decision: "cancel" });
      const stop = new AbortController();
      void until(() => work.notes.includes(`cancel ${text}`)).then(() => stop.abort());
      const code = `await tools.messenger.confirm_draft(${cancel});`;
      await invoke("codemode", { code }, stop.signal);
    },
    async () => undefined,
  );
  const answer = work.holdAnswers();
  await owner.say("second", "Withdraw it.", [], goOn());
  await owner.say("third", "Go on.", [], goOn());
  answer();
  const cancel = { text, proof: "[key left out]", decision: "cancel" };
  expect(given[2]).toContain(
    JSON.stringify([{ tool: "messenger__confirm_draft", arguments: cancel }]),
  );
  expect(given[2]).not.toContain(key);
});

const run = (code: string) => (invoke: Invoke) => invoke("codemode", { code });

test("after a restart a script that was not run leaves no word of itself behind", async () => {
  const { work, agentId, goOn } = await startWorker(
    run(save),
    // It has the key from before the restart, and no call says that this is one.
    run('const proof = "written-out-before"; throw new Error("No.");'),
  );
  await work.restart();
  const again = await work.owner("desk", undefined, { ...CARDS, chatApprovalCards: 1 });
  await again.say("second", "Go on.", [], goOn());
  const runs = work.ledger.subagents
    .listEvents(agentId)
    .filter(({ eventType }) => eventType === "codemode_run");
  expect(runs.map(({ detail }) => "codePreview" in detail)).toEqual([true, false]);
  expect(JSON.stringify(runs)).not.toContain("written-out-before");
});
