/** The notes on what a worker's scripts did are there to find faults, and need no key of a draft. */
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { noteBrain } from "./diagnostic-sources.ts";
import { openDiagnostics } from "./diagnostics.ts";
import { withoutDraftKeys } from "./message-review.ts";
import { CARDS, startTypedWork, write } from "./typed-work-fixture.ts";

useBrainDaemon();

const text = "Keyed the lamp is ready on Friday";

test("the notes on a worker's scripts have the script without the key of its draft", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-draft-key-"));
  const log = openDiagnostics({
    ledgerPath: join(dir, "ledger.sqlite"),
    environment: { OVERSEER_DIAGNOSTICS: "1" },
    macApp: false,
    version: "1.0.0",
  })!;
  const work = await startTypedWork();
  const owner = await work.owner("desk", undefined, { ...CARDS, chatApprovalCards: 1 });
  let key = "";
  work.helpWith(async (tools) => {
    const { agentId } = work.ledger.subagents.listForSession("desk")[0]!;
    let calls = 0;
    const run = async (code: string) => {
      const toolCallId = `script-${++calls}`;
      for (const threadId of [`subagent:${agentId}`, "subagent:another"])
        noteBrain({
          type: "model.finish",
          threadId,
          toolCalls: [{ id: toolCallId, name: "codemode", arguments: { code } }],
        });
      const ran = (await tools.invoke("codemode", { code }, { toolCallId })) as {
        data: { value: unknown };
      };
      return ran.data.value;
    };
    const save = `const draft = await tools.messenger.save_draft({ text: ${JSON.stringify(text)} });`;
    key = (await run(`${save} return draft.proof;`)) as string;
    const begins = "await tools.messenger.show_message";
    const look = `(${JSON.stringify({ text, proof: key })});`;
    // Without its key left out before the cut, this one would end in the middle of it.
    await run(`/* ${"-".repeat(390 - begins.length - look.indexOf(key))} */${begins}${look}`);
    await run(`throw new Error(JSON.stringify(${JSON.stringify({ proof: key })}));`);
    return "Done.";
  });
  await owner.say("first", "Write to Nora.", [], [write(text), "answers"]);
  await log.flushed();
  const files = join(dir, "diagnostics");
  const logged = readdirSync(files)
    .flatMap((name) => readFileSync(join(files, name), "utf8").split("\n"))
    .filter((line) => line.includes("script-") || line.includes("plugin.codemode_run"));
  await log.close();
  rmSync(dir, { recursive: true, force: true });

  expect(key).toEndWith('"');
  const { agentId } = work.ledger.subagents.listForSession("desk")[0]!;
  const events = work.ledger.subagents
    .listEvents(agentId)
    .filter(({ eventType }) => eventType === "codemode_run");
  const own = logged.filter((line) => !line.includes("subagent:another"));
  expect([events.length, own.length]).toEqual([3, 6]);
  const start = key.slice(0, 12);
  for (const notes of [JSON.stringify(events), own.join("\n")]) {
    expect(notes).not.toContain(start);
    expect(notes).toContain("tools.messenger.save_draft({ text:");
    expect(notes).toContain("[draft key]");
  }
  // The value means nothing to anybody else, so it is no secret of the whole log.
  expect(logged.join("\n")).toContain(start);
});

test("a key is replaced once, and a short one is left alone", () => {
  const note = 'send({ text: "a draft", proof: "draft key-0123" })';
  const replaced = 'send({ text: "a draft", proof: "[draft key]" })';
  const short = ["draft", "a", "key", "d", "e", "[", "]", "text"];
  expect(withoutDraftKeys(note, short)).toBe(note);
  // One key can hold another, or be in the words that stand for one.
  const keys = [...short, "draft key", "key-0123", "draft key-0123", "draft key-0123"];
  expect(withoutDraftKeys(note, keys)).toBe(replaced);
  expect(withoutDraftKeys("1.2+3(4)5", ["1.2+3(4)"])).toBe("[draft key]5");
});
