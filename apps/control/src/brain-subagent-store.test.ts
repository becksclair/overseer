import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";

function withSession() {
  const dir = mkdtempSync(join(tmpdir(), "overseer-subagent-store-"));
  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  const sessionId = "session-subagent-1";
  ledger.startSessionConnection(sessionId, "openai", "desktop");
  return {
    ledger,
    sessionId,
    [Symbol.dispose]() {
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("persists subagent metadata, isolated transcripts, skills, and structured events with cascade delete", () => {
  using ctx = withSession();
  const store = ctx.ledger.subagents;

  const created = store.create({
    agentId: "ag_test1",
    voiceSessionId: ctx.sessionId,
    threadGeneration: 1,
    agentType: "plugin",
    taskName: "Check TV playback",
    plugins: ["sky-bifrost-mcp"],
    model: {
      instanceId: "fireworks",
      model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
  });
  expect(created.status).toBe("idle");
  expect(created.plugins).toEqual(["sky-bifrost-mcp"]);

  store.recordLoadedSkill("ag_test1", "sky-bifrost-mcp/bex-tv");
  store.recordLoadedSkill("ag_test1", "sky-bifrost-mcp/bex-tv");
  expect(store.get("ag_test1")?.loadedSkills).toEqual(["sky-bifrost-mcp/bex-tv"]);

  store.transcripts.commit("subagent:ag_test1", {
    kind: "message",
    payload: JSON.stringify({
      message: { role: "user", content: [{ type: "text", text: "What is playing on Bex TV?" }] },
    }),
  });
  store.transcripts.commit("subagent:ag_test1", {
    kind: "message",
    payload: JSON.stringify({
      message: { role: "assistant", content: [{ type: "text", text: "Blade Runner is playing." }] },
    }),
    capture: { role: "assistant", text: "Blade Runner is playing." },
  });

  expect(store.transcripts.load("subagent:ag_test1")).toHaveLength(2);
  expect(store.readTranscriptTurns("ag_test1").map((t) => [t.role, t.text])).toEqual([
    ["user", "What is playing on Bex TV?"],
    ["assistant", "Blade Runner is playing."],
  ]);

  // Isolated from main session brain_transcript_entries so Hindsight never captures raw subagent output.
  expect(ctx.ledger.brainTranscripts.transcripts.load(`${ctx.sessionId}/1`)).toEqual([]);

  store.appendEvent("ag_test1", ctx.sessionId, "mcp_call", {
    plugin: "sky-bifrost-mcp",
    server: "sky-bifrost",
    tool: "now_playing",
    durationMs: 42,
  });
  store.updateStatus("ag_test1", "completed", { summary: "Blade Runner on living room TV." });

  const events = store.listEvents("ag_test1");
  expect(events).toHaveLength(1);
  expect(events[0]?.eventType).toBe("mcp_call");
  expect(events[0]?.detail.tool).toBe("now_playing");
  expect(store.listForSession(ctx.sessionId, { threadGeneration: 1 })[0]?.summary).toBe(
    "Blade Runner on living room TV.",
  );

  // Deleting the parent session cascades all subagent records, entries, and events.
  ctx.ledger.database.run("DELETE FROM sessions WHERE session_id = ?", [ctx.sessionId]);
  expect(store.get("ag_test1")).toBeUndefined();
  expect(store.listEvents("ag_test1")).toEqual([]);
  expect(store.transcripts.load("subagent:ag_test1")).toEqual([]);
});
