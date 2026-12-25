import { expect, test } from "bun:test";
import { renderLivePointerIndex } from "./context-pointers.ts";
import { createContextPointerToolBinding, fastPeekPointers } from "./context-pointer-peek.ts";
import { Ledger } from "./ledger.ts";
import { brainPointerIndex } from "./context-pointer-sources.ts";

test("foreground index follows scoped durable sources, hides external text and resets on compaction and exclusion", () => {
  const ledger = new Ledger(":memory:");
  try {
    for (const id of ["mine", "other"]) ledger.startSessionConnection(id, "openai", "desktop");
    const base = {
      voiceSessionId: "mine",
      threadGeneration: 1,
      agentType: "general" as const,
      taskName: "UNTRUSTED_CANARY",
      plugins: [],
      model: { instanceId: "brain", model: "test", options: [] },
    };
    ledger.subagents.create({ ...base, agentId: "allowed" });
    ledger.subagents.create({
      ...base,
      agentId: "plugin",
      agentType: "plugin",
      plugins: ["skyphone"],
    });
    ledger.subagents.create({ ...base, agentId: "other", voiceSessionId: "other" });
    ledger.subagents.create({ ...base, agentId: "other-generation", threadGeneration: 2 });
    const db = ledger.database;
    const now = Date.now();
    db.run(
      `INSERT INTO coding_worker_jobs(job_id,session_id,thread_generation,namespace,project_id,instance_id,model,thread_id,state,created_at) VALUES('job','mine',1,'ns','project','instance','model','my-thread','open',?)`,
      [now],
    );
    db.run(
      `INSERT INTO routines(routine_id,kind,title,timezone,run_at,created_at) VALUES('r','once','time','UTC',?,?)`,
      [now, now],
    );
    db.run(
      `INSERT INTO routine_runs(run_id,routine_id,occurrence_key,due_at,state,claimed_at,completed_at) VALUES('run','r','once',?,'completed',?,?)`,
      [now, now, now],
    );
    db.run(
      `INSERT INTO daemon_reminder_creates(approval_id,dispatch_id,session_id,owner_id,scope_key,title,run_at,timezone,created_at,expires_at,status,reminder_id) VALUES('a','b','mine','user','["mine","user","client",1,1]','time',?,'UTC',?,?,'created','r')`,
      [now, now, now],
    );
    let allow = true;
    const tracker = brainPointerIndex(ledger, "mine/1", () => allow);
    const initial = tracker.consume("prompt");
    expect(initial).toContain("Context Pointers");
    expect(initial).not.toContain("UNTRUSTED_CANARY");
    expect(initial).toContain("T3 coding job job");
    expect(
      ledger.contextPointers
        .listPointers("mine")
        .map((p) => p.refId)
        .toSorted(),
    ).toEqual(["allowed", "my-thread", "run"]);
    expect(tracker.consume("prompt")).toBeUndefined();
    ledger.subagents.updateStatus("allowed", "running");
    const delta = tracker.consume("prompt");
    expect(delta).toContain("active");
    expect(delta).not.toContain("Context Pointers (");
    tracker.reset();
    expect(tracker.consume("prompt")).toContain("Context Pointers");
    allow = false;
    expect(tracker.consume("prompt")).toBeUndefined();
    allow = true;
    expect(tracker.consume("prompt")).toContain("Context Pointers");
    expect(brainPointerIndex(ledger, "mine/2", () => true).consume("prompt")).toBeUndefined();
  } finally {
    ledger.close();
  }
});

test("first-party T3 jobs preserve capture on both peek paths and compaction; stricter provenance sticks", async () => {
  const ledger = new Ledger(":memory:");
  try {
    ledger.startSessionConnection("mine", "openai", "desktop");
    ledger.database.run(
      `INSERT INTO coding_worker_jobs(job_id,session_id,thread_generation,namespace,project_id,instance_id,model,thread_id,state,created_at) VALUES('job','mine',1,'ns','violet','instance','model','thread','open',?)`,
      [Date.now()],
    );
    const index = brainPointerIndex(ledger, "mine/1", () => true);
    expect(index.consume("prompt")).toContain("violet");
    const store = ledger.contextPointers;
    const pointer = store.getByRef("mine", "t3_thread", "thread")!;
    expect(pointer.trust).toBe("owner_memory");
    expect(renderLivePointerIndex(store.listPointers("mine")).hasUntrusted).toBe(false);
    const peek = fastPeekPointers({
      store,
      parentSessionId: "mine",
      utterance: "What happened to my violet coding job?",
    });
    expect(peek.hits).toHaveLength(1);
    expect(peek.preserveCapture).toBe(true);
    const binding = createContextPointerToolBinding({
      store,
      currentSessionId: "mine",
      trustTier: "owner",
    });
    for (const [name, args] of [
      ["search_pointers", { query: "violet" }],
      ["peek_context", { pointerId: pointer.pointerId }],
    ] as const)
      expect(await binding.invoke(name, args, { toolCallId: name })).toMatchObject({
        preserveCapture: true,
        privateContext: false,
      });
    store.upsertPointer({
      parentSessionId: "mine",
      refId: "thread",
      kind: "t3_thread",
      title: "External",
      summary: "Private",
      state: "waiting",
      trust: "untrusted_external",
    });
    index.consume("prompt");
    expect(store.getPointer(pointer.pointerId)?.trust).toBe("untrusted_external");
  } finally {
    ledger.close();
  }
});
