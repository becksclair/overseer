import { expect, test } from "bun:test";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { Ledger } from "./ledger.ts";
import { installMessenger } from "./messenger-plugin-fixture.ts";
import type { PortableMcpCallAuthorization } from "./portable-mcp-pool.ts";

test("a plugin worker passes on a file it was handed, and only the plugin gets the bytes", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "overseer-handed-files-")));
  const photo = Buffer.from(Array.from({ length: 40_000 }, (_, index) => index % 251));
  const path = join(dir, "red lighthouse.jpg");
  writeFileSync(path, photo);

  const ledger = new Ledger(join(dir, "data/ledger.sqlite"));
  ledger.operatorDriver = "brain";
  const session = "session-files";
  ledger.startSessionConnection(session, "openai", "desktop");
  const messenger = await installMessenger(dir, ledger);

  const ref = "overseer-file:1";
  const prompts: string[] = [];
  const brain = makeFakeBrainFactory(async (_agentId, given, _turn, tools) => {
    const run = (await (tools as OperatorToolBinding).invoke(
      "codemode",
      {
        code: `return await tools.messenger.attach(${JSON.stringify({
          media: { mime_type: "image/jpeg", data_base64: given },
          caption: `About ${ref}`,
        })});`,
      },
      { toolCallId: "attach" },
    )) as { data: unknown };
    return JSON.stringify(run.data).replaceAll("\\", "");
  });
  const { createSubagent } = brain;
  brain.createSubagent = (agentId, model, systemPrompt, options) => {
    prompts.push(systemPrompt);
    return createSubagent(agentId, model, systemPrompt, options);
  };
  let allowed = true;
  const coordinator = new BrainSubagentCoordinator({
    brain,
    store: ledger.subagents,
    ...messenger.workers,
    resolveModel: () => ({ instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] }),
    allowResults: () => allowed,
  });
  const cards: unknown[] = [];
  const authorizePluginCall: PortableMcpCallAuthorization = (call) => {
    cards.push(call.arguments);
    return true;
  };
  const spawn = (args: Record<string, unknown>) =>
    coordinator
      .bind({
        sessionId: session,
        threadGeneration: 1,
        isCurrent: () => true,
        authorizePluginCall,
      })
      .invoke(
        "spawn_agent",
        { task_name: "Send a photo", message: ref, ...args },
        { toolCallId: crypto.randomUUID() },
      ) as Promise<{ kind: string; reason?: string; data: { agentId: string } }>;

  try {
    const sent = await spawn({ plugins: ["messenger"], files: [path] });
    expect(messenger.received).toEqual([photo.toString("base64")]);
    expect(prompts[0]).toContain(`- ${ref} is "red lighthouse.jpg" (image/jpeg, 40000 bytes)`);
    // The owner reads the path. The worker's prompt, its answer and its history have the reference.
    expect(cards).toEqual([
      { media: { mime_type: "image/jpeg", data_base64: path }, caption: `About ${ref}` },
    ]);
    const seen = JSON.stringify([
      cards,
      prompts,
      sent,
      ledger.subagents.listEvents(sent.data.agentId),
    ]);
    expect(JSON.stringify(sent)).toContain(ref);
    expect(seen).not.toContain(photo.toString("base64").slice(0, 64));

    const uri = await spawn({
      plugins: ["messenger"],
      files: [path],
      message: `data:image/jpeg;base64,${ref}`,
    });
    expect(uri.kind).toBe("untrusted");
    expect(messenger.received[1]).toBe(`data:image/jpeg;base64,${photo.toString("base64")}`);
    // The card would leave out the content of a data URI, and the path with it.
    expect(cards[1]).toMatchObject({ media: { data_base64: path } });

    // A reference to nothing never goes out as if it were the file, with files or without.
    const wrong = await spawn({
      plugins: ["messenger"],
      files: [path],
      message: "overseer-file:1/red lighthouse.jpg",
    });
    const none = await spawn({ plugins: ["messenger"] });
    for (const reply of [wrong, none])
      expect(JSON.stringify(reply)).toContain("is not a file you hold");
    expect(messenger.received).toHaveLength(2);
    expect(cards).toHaveLength(2);

    const missing = await spawn({ plugins: ["messenger"], files: [path, join(dir, "none.jpg")] });
    expect(missing).toMatchObject({ kind: "denied" });
    expect(missing.reason).toContain("Nothing exists at this path.");
    const token = join(dir, "data/control.token");
    writeFileSync(token, "invented-token");
    const closed = await spawn({ plugins: ["messenger"], files: [token] });
    expect(closed).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining("closed to workers"),
    });
    expect(await spawn({ agent_type: "general", files: [path] })).toMatchObject({ kind: "denied" });
    allowed = false;
    expect(await spawn({ plugins: ["messenger"], files: [path] })).toMatchObject({
      kind: "denied",
    });
    expect(messenger.received).toHaveLength(2);
  } finally {
    await coordinator.close();
    await messenger.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
