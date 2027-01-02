import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProblemReportLaunch } from "@overseer/operator-contract";
import { toolService } from "./control-service-fixture.ts";
import { Ledger } from "./ledger.ts";
import { startSession } from "./main-conversation-fixture.ts";
import { MemoryChecks, memoryCheckTool } from "./memory-checks.ts";

const receipt = { threadId: "check", link: "https://t3.example/threads/test/check" };
function inspector() {
  let status = "running";
  return {
    finish() {
      status = "completed";
    },
    async readThreadActivity() {
      return {
        thread: { ...receipt, title: "Check", status, latestRunId: "run" },
        items: [
          {
            itemId: "final",
            type: "assistant_message",
            runId: "run",
            text: "Writes look good.\n\nHere are the details.",
          },
        ],
      };
    },
  };
}

test("a lost launch and a restart keep one T3 key, one chat message and one notification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "check-memory-"));
  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  startSession(ledger, "chat");
  const calls: ProblemReportLaunch[] = [];
  const alerts: string[] = [];
  const t3 = inspector();
  const open = () =>
    new MemoryChecks({
      ledger,
      inspector: t3,
      launch: async (input) => {
        calls.push(input);
        if (calls.length === 1) throw new Error("reply lost");
        return receipt;
      },
      alert: (_, key) => alerts.push(key),
      publish: () => {},
    });
  let checks = open();
  try {
    await expect(checks.start("one", "old answers")).rejects.toThrow("reply lost");
    expect(checks.status().state).toBe("retry");
    checks.close();
    checks = open();
    expect(await checks.start("one")).toMatchObject({ ...receipt, state: "running" });
    expect(calls[0]).toEqual(calls[1]!);
    expect(calls[0]!.message).toContain(".agents/skills/check-memory-and-skills/SKILL.md");
    expect(calls[0]!.message).toContain("old answers");
    await checks.refresh();
    t3.finish();
    await checks.refresh();
    checks.close();
    checks = open();
    expect(await checks.start("one")).toMatchObject({ ...receipt, state: "completed" });
    expect(alerts).toEqual(["memory-check:one"]);
    expect(
      ledger.replay("chat", 0).events.filter((e) => e.type === "AssistantTurnFinal"),
    ).toMatchObject([{ payload: { text: "Writes look good.\n\n" + receipt.link } }]);
    expect(ledger.phoneErrands.listInboxItems({ kind: "job_result" })).toHaveLength(1);
    expect(calls).toHaveLength(2);
    await checks.start("two");
    expect(calls[2]!.message).toContain(receipt.link);
  } finally {
    checks.close();
    ledger.close();
    rmSync(dir, { recursive: true });
  }
});

test("Settings on either device and the owner's typed and spoken tools share a launch", async () => {
  const calls: ProblemReportLaunch[] = [];
  await using fixture = toolService(
    {
      launchProblemReport: async (input) => {
        calls.push(input);
        return receipt;
      },
      pointerInspector: inspector(),
    },
    "How well do you remember things?",
  );
  await fixture.connect("owner", "android");
  const { service } = fixture;
  const url = "http://127.0.0.1:" + service.port + "/v1/settings/memory-check";
  const request = { requestId: crypto.randomUUID(), focus: "recent calls" };
  const post = () =>
    fetch(url, {
      method: "POST",
      headers: { "x-fixture-device": "1" },
      body: JSON.stringify(request),
    });
  expect(await (await fetch(url)).json()).toEqual({ state: "none" });
  for (const voice of [true, false]) {
    const binding = service.bindOperatorTools(
      fixture.scope("owner"),
      voice ? "read-only" : "user",
      Promise.resolve(true),
      () => true,
      undefined,
      undefined,
      false,
      voice,
    )!;
    expect(binding.tools.map((t) => t.name)).toContain(memoryCheckTool.name);
    const answer = await binding.invoke(
      memoryCheckTool.name,
      { focus: request.focus },
      { toolCallId: crypto.randomUUID() },
    );
    expect(answer).toMatchObject({ ...receipt, state: "running" });
  }
  expect(await (await post()).json()).toMatchObject(receipt);
  expect(await (await fetch(url)).json()).toMatchObject({ ...receipt, state: "running" });
  expect(calls).toHaveLength(1);
});
