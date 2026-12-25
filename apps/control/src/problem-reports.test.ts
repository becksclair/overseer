import { readFile } from "node:fs/promises";
import { expect, test } from "bun:test";
import type { ProblemReportLaunch } from "@overseer/operator-contract";
import { append, exchange, reset, startSession } from "./main-conversation-fixture.ts";
import type { Sources } from "@overseer/protocol";
import { PROBLEM_REPORT_SKILL_PATH, ProblemReports } from "./problem-reports.ts";
import { createControlService, Ledger } from "./service.ts";
import { recordSources } from "./source-labels.ts";
import { startBoundSession } from "./test-support.ts";

test("report retries send the original conversation once and return its receipt after restart", async () => {
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "t3";
  const epoch = startBoundSession(ledger, "session", "openai", "desktop", {
    voiceSessionId: "session",
    threadGeneration: 1,
    contextEpoch: 1,
    opencodeSessionId: "operator-thread",
    directory: "/operator",
    agent: "overseer",
    providerId: "test",
    modelId: "test",
    variant: "",
  });
  function say(text: string) {
    ledger.appendEvent("session", epoch, {
      eventId: crypto.randomUUID(),
      source: "desktop",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: crypto.randomUUID(), text },
    });
  }
  const calls: ProblemReportLaunch[] = [];
  const choice = { instanceId: "codex", model: "chosen", effort: "high" };
  const receipt = { threadId: "repair", link: "https://t3.example/threads/env/repair" };
  const start = () =>
    createControlService({
      ledger,
      authenticate: (request) =>
        request.headers.has("x-device") ? { kind: "device", deviceId: "other" } : true,
      reportDefaultModel: async () => choice,
      launchProblemReport: async (input) => {
        calls.push(input);
        if (calls.length === 1) throw new Error("T3 response lost");
        await Bun.sleep(10);
        return receipt;
      },
    });
  let service = start();
  const report = {
    requestId: crypto.randomUUID(),
    sessionId: "session",
    description: "Correct the reply",
    platform: "desktop",
    appVersion: "1.2.3",
    choice,
    images: [{ name: " example.png", mime: "image/png", dataBase64: "iVBORw0KGgo=" }],
  };
  function post(body: unknown, device = false) {
    return fetch(`http://localhost:${service.port}/v1/problem-reports`, {
      method: "POST",
      headers: device ? { "x-device": "1" } : {},
      body: JSON.stringify(body),
    });
  }
  try {
    const defaults = await fetch(
      `http://localhost:${service.port}/v1/problem-reports/default-model`,
    );
    expect(await defaults.json()).toEqual(choice);
    say("Before send");
    expect((await post(report, true)).status).toBe(403);
    expect(
      (await post({ ...report, images: [{ ...report.images[0], dataBase64: "bm90IGFuIGltYWdl" }] }))
        .status,
    ).toBe(400);
    expect(calls).toHaveLength(0);
    expect((await post(report)).status).toBe(502);
    say("After send");
    await service.close();
    service = start();
    const [first, second] = await Promise.all([post(report), post(report)]);
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual(receipt);
    expect(await second.json()).toEqual(receipt);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ ...calls[0]!, assertCurrent: expect.any(Function) });
    expect(calls[0]!.message).toStartWith("Full send this Overseer problem report");
    expect(calls[0]!.message).toContain("The user authorizes the GitHub issue");
    expect(calls[0]!.message).toContain(PROBLEM_REPORT_SKILL_PATH);
    expect(calls[0]!.message).toContain("handle-problem-report");
    expect(calls[0]!.message).toContain("full-send skill");
    expect(calls[0]!.message).toContain("Before send");
    expect(calls[0]!.message).toContain("operator-thread");
    expect(calls[0]!.message).not.toContain("After send");
    expect(calls[0]!.choice).toEqual(choice);
    expect(calls[0]!.images).toEqual([{ ...report.images[0]!, name: "example.png" }]);
    await service.close();
    service = start();
    expect(await (await post(report)).json()).toEqual(receipt);
    expect((await post({ ...report, description: "Different request" })).status).toBe(409);
    expect(calls).toHaveLength(2);
    expect(
      (await post({ ...report, requestId: crypto.randomUUID(), sessionId: undefined, images: [] }))
        .status,
    ).toBe(201);
    expect(calls.at(-1)!.message).not.toContain("Before send");
  } finally {
    await service.close();
    ledger.close();
  }
});

test("a report leaves out what a Reset cleared, and says how much", async () => {
  const ledger = new Ledger(":memory:");
  try {
    startSession(ledger, "session");
    const say = (leg: string, text: string) => {
      ledger.usage.upsertVoiceUsage({
        voiceSessionId: "session",
        providerSessionId: leg,
        logicalCallId: leg,
        seconds: 1,
      });
      const turnId = `voice:${leg}:user:${crypto.randomUUID()}`;
      append(ledger, "session", {
        eventId: turnId,
        source: "openai",
        type: "UserTurnFinal",
        payload: { turnId, text },
      });
    };
    const messages: string[] = [];
    const reports = new ProblemReports(ledger, async ({ message }) => {
      messages.push(message);
      if (messages.length === 1) throw new Error("T3 response lost");
      return { threadId: "repair", link: "https://t3.example/threads/env/repair" };
    });
    const report = {
      requestId: crypto.randomUUID(),
      sessionId: "session",
      description: "Correct the reply",
      platform: "desktop" as const,
      appVersion: "1.2.3",
      choice: { instanceId: "codex", model: "chosen", effort: "high" },
      images: [],
    };
    say("first", "The surprise is a kayak.");
    await expect(reports.submit(report)).rejects.toThrow("T3 response lost");
    expect(messages[0]).toContain("kayak");

    reset(ledger, "session");
    say("first", "Hide the kayak behind the boathouse.");
    say("second", "What is the weather?");
    // A retry of the first report, and a new one.
    await reports.submit(report);
    await reports.submit({ ...report, requestId: crypto.randomUUID() });
    for (const message of messages.slice(1)) expect(message).not.toContain("kayak");
    expect(messages[1]).toMatch(/"leftOutAfterReset":[1-9]/u);
    expect(messages[2]).toContain("What is the weather?");
    expect(messages[2]).toContain('"leftOutAfterReset":1}');
  } finally {
    ledger.close();
  }
});

test("a report that a Reset overtakes is not sent, and can be sent again without the words", async () => {
  const ledger = new Ledger(":memory:");
  try {
    startSession(ledger, "session");
    exchange(ledger, "session", "What is the surprise?", "A kayak.");
    const messages: string[] = [];
    let isOvertaken = true;
    const reports = new ProblemReports(ledger, async ({ message, assertCurrent }) => {
      assertCurrent!();
      if (isOvertaken) reset(ledger, "session");
      isOvertaken = false;
      assertCurrent!();
      messages.push(message);
      return { threadId: "repair", link: "https://t3.example/threads/env/repair" };
    });
    const report = {
      requestId: crypto.randomUUID(),
      sessionId: "session",
      description: "Correct the reply",
      platform: "desktop" as const,
      appVersion: "1.2.3",
      images: [],
    };
    await expect(reports.submit(report)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("Send it again"),
    });
    expect(messages).toEqual([]);

    await reports.submit(report);
    expect(messages).toHaveLength(1);
    expect(messages[0]).not.toContain("kayak");
  } finally {
    ledger.close();
  }
});

test("a report leaves out what was cleared, and does not show what is kept out of the rest", async () => {
  const ledger = new Ledger(":memory:");
  try {
    startSession(ledger, "session");
    const reply = (leg: string, text: string, sources: Sources) => {
      const turnId = `voice:${leg}:assistant:${crypto.randomUUID()}`;
      append(ledger, "session", {
        eventId: turnId,
        source: "openai",
        type: "AssistantTurnFinal",
        payload: { turnId, text },
      });
      recordSources(ledger.database, "session", turnId, sources);
    };
    const task = (taskId: string, title: string, summary: string) => {
      append(ledger, "session", { type: "TaskAccepted", taskId, payload: { title } });
      append(ledger, "session", { type: "TaskCompleted", taskId, payload: { summary } });
    };
    ledger.usage.upsertVoiceUsage({
      voiceSessionId: "session",
      providerSessionId: "first",
      logicalCallId: "first",
      seconds: 1,
    });
    reply("first", "A marzipan submarine.", "kept-out");
    reset(ledger, "session");
    // The call that had the Reset repeats it.
    reply("first", "As I said, marzipan.", []);
    reply("second", "A pistachio airship.", "kept-out");
    reply("second", "The shop opens at nine.", []);
    recordSources(ledger.database, "session", "look", "kept-out");
    task("look", "Note what is on the desk", "A walrus jar.");
    // What was left for the voice of it, shown to the owner after the call. It belongs to no task.
    append(ledger, "session", {
      eventId: "voice-note:look-done",
      source: "system",
      ingestionPolicy: "exclude",
      type: "AssistantTurnFinal",
      payload: { turnId: "voice-note:look-done", text: "Say that the walrus jar is half full." },
    });

    let message = "";
    const late = `voice:second:assistant:late`;
    let isFoundLate = true;
    const reports = new ProblemReports(ledger, async (launched) => {
      // A verdict that comes while the report is on its way takes it back.
      if (isFoundLate) recordSources(ledger.database, "session", late, "kept-out");
      isFoundLate = false;
      launched.assertCurrent!();
      message = launched.message;
      return { threadId: "repair", link: "https://t3.example/threads/env/repair" };
    });
    const report = {
      requestId: crypto.randomUUID(),
      sessionId: "session",
      description: "Correct the reply",
      platform: "desktop" as const,
      appVersion: "1.2.3",
      images: [],
    };
    append(ledger, "session", {
      eventId: late,
      source: "openai",
      type: "AssistantTurnFinal",
      payload: { turnId: late, text: "A nougat tandem." },
    });
    await expect(reports.submit(report)).rejects.toMatchObject({ status: 409 });
    expect(message).toBe("");

    await reports.submit(report);
    expect(message).not.toMatch(/marzipan|pistachio|walrus|nougat/u);
    expect(message).toContain("The shop opens at nine.");
    expect(message).toContain("Note what is on the desk");
    expect(message).toContain("(This reply is not shown here.)");
    expect(message).toContain('"leftOutAfterReset":1}');
  } finally {
    ledger.close();
  }
});

test("problem report skill exists at the referenced path", async () => {
  const skill = await readFile(
    new URL(`../../../${PROBLEM_REPORT_SKILL_PATH}`, import.meta.url),
    "utf8",
  );
  expect(skill).toContain("name: handle-problem-report");
});
