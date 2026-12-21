import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAIN_PROVIDER, BrainOperatorManager } from "@overseer/brain-operator";
import type { OperatorModelSelection } from "@overseer/operator-contract";
import type { TandemPicker } from "@overseer/provider-openai";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { Ledger } from "./ledger.ts";
import { DEFAULT_BRAIN_MODEL } from "./operator-drivers.ts";
import {
  parseSubagentsConfig,
  type ResolvedTandem,
  type TandemSelection,
} from "./subagents-config.ts";
import {
  applicableCandidates,
  chooseTandem,
  migrateTaskEffortChoices,
  storedEffort,
  TaskEffortChoices,
} from "./task-effort-choice.ts";

const model = (
  effort?: string,
  id = "gpt-brain",
  instanceId = "brain",
): OperatorModelSelection => ({
  instanceId,
  model: id,
  options: effort === undefined ? [] : [{ id: "reasoningEffort", value: effort }],
});
const tandem = (name: string, selection: OperatorModelSelection): ResolvedTandem => ({
  name,
  description: `${name} tandem`,
  model: selection,
});
// As the subagents file resolves it: the static tandem is one of the candidates.
const STEADY = tandem("steady", model("medium"));
const SELECTION: TandemSelection = {
  static: STEADY,
  candidates: [STEADY, tandem("quick", model("low")), tandem("deep", model("high"))],
};
const TASK = { commandId: "command-1", sessionId: "session-1", taskId: "task-1" };

function store() {
  const database = new Database(":memory:", { strict: true });
  database.exec("PRAGMA foreign_keys = ON");
  database.exec(
    "CREATE TABLE task_dispatches (command_id TEXT PRIMARY KEY, session_id TEXT) STRICT",
  );
  database.exec("CREATE TABLE legacy_operator_quarantine (session_id TEXT PRIMARY KEY) STRICT");
  database.query("INSERT INTO task_dispatches VALUES (?, ?)").run(TASK.commandId, TASK.sessionId);
  migrateTaskEffortChoices(database);
  migrateTaskEffortChoices(database);
  return { database, choices: new TaskEffortChoices(database, () => 1) };
}

describe("task effort choices", () => {
  test("a task is reserved once and settles once", () => {
    const { choices } = store();
    expect(choices.lookup(TASK.commandId)).toBeUndefined();
    expect(choices.reserve(TASK)).toBe(true);
    expect(choices.reserve(TASK)).toBe(false);
    expect(choices.lookup(TASK.commandId)).toEqual({ state: "reserved" });

    const chosen = { state: "chosen", name: "deep", modelId: "gpt-brain", effort: "high" } as const;
    expect(choices.settle(TASK.commandId, chosen)).toBe(true);
    expect(choices.settle(TASK.commandId, { state: "none", reason: "failed" })).toBe(false);
    expect(choices.reserve(TASK)).toBe(false);
    expect(choices.lookup(TASK.commandId)).toEqual(chosen);
  });

  test("a reservation left open is abandoned, never asked about again", () => {
    const { choices } = store();
    choices.reserve(TASK);
    expect(choices.abandonUnsettled()).toBe(1);
    expect(choices.abandonUnsettled()).toBe(0);
    expect(choices.lookup(TASK.commandId)).toEqual({ state: "none", reason: "abandoned" });
    expect(choices.reserve(TASK)).toBe(false);
    expect(choices.settle(TASK.commandId, { state: "none", reason: "failed" })).toBe(false);
  });

  test("an open reservation on a claimed task marks it provably unsent", () => {
    const { database, choices } = store();
    database.exec("ALTER TABLE task_dispatches ADD COLUMN state TEXT");
    database.exec("ALTER TABLE task_dispatches ADD COLUMN queued_at TEXT");
    database.query("UPDATE task_dispatches SET state = 'dispatching'").run();
    expect(choices.unsentReservations()).toEqual([]);
    choices.reserve(TASK);
    expect(choices.unsentReservations()).toEqual([{ commandId: TASK.commandId, queued: false }]);
    choices.settle(TASK.commandId, { state: "chosen", name: "steady", modelId: "gpt-brain" });
    expect(choices.unsentReservations()).toEqual([]);
  });

  test("rows belong to a task dispatch and go with it", () => {
    const { database, choices } = store();
    expect(() => choices.reserve({ ...TASK, commandId: "unknown" })).toThrow();
    choices.reserve(TASK);
    database.query("DELETE FROM task_dispatches").run();
    expect(choices.lookup(TASK.commandId)).toBeUndefined();
  });

  test("the table refuses an effort outside the set and an unsettled choice", () => {
    const { database, choices } = store();
    choices.reserve(TASK);
    expect(() => database.query("UPDATE task_effort_choices SET effort = 'xhigh'").run()).toThrow();
    expect(() =>
      choices.settle(TASK.commandId, {
        state: "chosen",
        name: "deep",
        modelId: "gpt-brain",
        effort: "max" as "high",
      }),
    ).toThrow();
    expect(() => database.query("UPDATE task_effort_choices SET state = 'none'").run()).toThrow();
  });
});

describe("applicable candidates", () => {
  test("applies only while the bound model and effort are the static tandem's", () => {
    expect(applicableCandidates(SELECTION, model("medium"))?.map((c) => c.name)).toEqual([
      "steady",
      "quick",
      "deep",
    ]);
    // A different owner setting wins: no "low means unset" assumption either way.
    expect(applicableCandidates(SELECTION, model("low"))).toBeUndefined();
    expect(applicableCandidates(SELECTION, model())).toBeUndefined();
    expect(applicableCandidates(SELECTION, model("medium", "other"))).toBeUndefined();
    expect(applicableCandidates(SELECTION, model("medium", "gpt-brain", "codex"))).toBeUndefined();
  });

  test.each([
    ["another model", [tandem("quick", model("low", "other"))]],
    ["another provider", [tandem("quick", model("low", "gpt-brain", "codex"))]],
    ["the static effort again", [tandem("quick", model("medium"))]],
    ["a repeated effort", [tandem("quick", model("low")), tandem("fast", model("low"))]],
    ["a repeated name", [tandem("steady", model("low"))]],
    ["an effort outside the set", [tandem("max", model("xhigh"))]],
    ["no effort", [tandem("plain", model())]],
  ])("a candidate on %s makes the whole option inert", (_, others) => {
    const candidates = [STEADY, ...others];
    expect(applicableCandidates({ ...SELECTION, candidates }, model("medium"))).toBeUndefined();
  });

  test.each([
    [
      "the static tandem is not listed",
      [tandem("quick", model("low")), tandem("deep", model("high"))],
    ],
    [
      "the listed static entry has another effort",
      [tandem("steady", model("low")), tandem("deep", model("high"))],
    ],
    ["the static tandem is the only candidate", [STEADY]],
  ])("inert when %s", (_, candidates) => {
    expect(applicableCandidates({ ...SELECTION, candidates }, model("medium"))).toBeUndefined();
  });

  test("applies to the selection the subagents file resolves to", async () => {
    const catalog = await new BrainOperatorManager({ systemPrompt: "Test." }).catalog();
    const selection = parseSubagentsConfig(
      `version = 1
[tandems]
steady = { provider = "${BRAIN_PROVIDER}", model = "${DEFAULT_BRAIN_MODEL}", effort = "low", description = "Everyday" }
deep = { provider = "${BRAIN_PROVIDER}", model = "${DEFAULT_BRAIN_MODEL}", effort = "high", description = "Careful" }
[foreground]
tandem = "steady"
adaptive = { picker = "decisions", candidates = ["steady", "deep"] }`,
      catalog,
    ).foreground!;
    const bound = selection.static.model;
    expect(applicableCandidates(selection, bound)?.map((c) => c.name)).toEqual(["steady", "deep"]);
  });
});

const chosen = (name: string, effort: "low" | "medium" | "high", modelId = "gpt-brain") =>
  ({ state: "chosen", name, modelId, effort }) as const;
const stuck = () => new Promise<never>(() => {});

describe("stored effort", () => {
  test("a stored choice on the bound model passes its effort, whatever is configured now", () => {
    expect(storedEffort(chosen("deep", "high"), model("medium"))).toBe("high");
  });

  test("passes nothing for a static choice, another model, or no choice", () => {
    // A static tandem's choice is stored without an effort.
    expect(
      storedEffort({ state: "chosen", name: "steady", modelId: "gpt-brain" }, model()),
    ).toBeUndefined();
    expect(storedEffort(chosen("deep", "high", "other"), model("medium"))).toBeUndefined();
    expect(storedEffort(chosen("deep", "max" as "high"), model("medium"))).toBeUndefined();
    expect(storedEffort({ state: "none", reason: "failed" }, model())).toBeUndefined();
    expect(storedEffort({ state: "reserved" }, model())).toBeUndefined();
    expect(storedEffort(undefined, model())).toBeUndefined();
  });
});

describe("choosing a tandem", () => {
  const candidates = applicableCandidates(SELECTION, model("medium"))!;
  const run = (
    options: {
      probe?: (signal: AbortSignal) => Promise<void>;
      pick?: TandemPicker;
      timeoutMs?: number;
    },
    request: { signal?: AbortSignal; stillWanted?: () => boolean } = {},
  ) => {
    const calls = { probe: 0, pick: [] as Parameters<TandemPicker>[0][] };
    const outcome = chooseTandem(
      {
        probe: async (signal) => {
          calls.probe++;
          await options.probe?.(signal);
        },
        pick: async (input) => {
          calls.pick.push(input);
          return (options.pick ?? (async () => "deep"))(input);
        },
        timeoutMs: options.timeoutMs ?? 1_000,
      },
      {
        excerpt: "Plan the trip",
        candidates,
        signal: request.signal ?? new AbortController().signal,
        stillWanted: request.stillWanted ?? (() => true),
      },
    );
    return { outcome, calls };
  };

  test("probes, then picks from names and descriptions only", async () => {
    const { outcome, calls } = run({});
    expect(await outcome).toEqual({ state: "chosen", tandem: candidates[2]! });
    expect(calls.probe).toBe(1);
    expect(calls.pick).toHaveLength(1);
    expect(calls.pick[0]!.excerpt).toBe("Plan the trip");
    expect(calls.pick[0]!.candidates).toEqual(
      candidates.map(({ name, description }) => ({ name, description })),
    );
  });

  test("a failed probe asks the picker nothing", async () => {
    const { outcome, calls } = run({ probe: () => Promise.reject(new Error("no credential")) });
    expect(await outcome).toEqual({ state: "none", reason: "failed" });
    expect(calls.pick).toHaveLength(0);
  });

  test("an unknown or absent answer is unconfident; a picker that throws failed", async () => {
    expect(await run({ pick: async () => "elsewhere" }).outcome).toEqual({
      state: "none",
      reason: "unconfident",
    });
    expect(await run({ pick: async () => undefined }).outcome).toEqual({
      state: "none",
      reason: "unconfident",
    });
    expect(
      await run({
        pick: async () => {
          throw new Error("down");
        },
      }).outcome,
    ).toEqual({ state: "none", reason: "failed" });
  });

  test("the deadline covers a stuck probe and a stuck pick, and aborts each", async () => {
    let probeSignal: AbortSignal | undefined;
    const probe = run({
      probe: (signal) => {
        probeSignal = signal;
        return stuck();
      },
      timeoutMs: 20,
    });
    expect(await probe.outcome).toEqual({ state: "none", reason: "timeout" });
    expect(probeSignal?.aborted).toBe(true);
    expect(probe.calls.pick).toHaveLength(0);

    let pickSignal: AbortSignal | undefined;
    const pick = run({
      pick: ({ signal }) => {
        pickSignal = signal;
        return stuck();
      },
      timeoutMs: 20,
    });
    expect(await pick.outcome).toEqual({ state: "none", reason: "timeout" });
    expect(pickSignal?.aborted).toBe(true);
  });

  test("a cancel aborts a stuck probe, and a late answer is ignored", async () => {
    const abort = new AbortController();
    const probe = Promise.withResolvers<void>();
    let probeSignal: AbortSignal | undefined;
    const { outcome, calls } = run(
      {
        probe: (signal) => {
          probeSignal = signal;
          return probe.promise;
        },
      },
      { signal: abort.signal },
    );
    await Bun.sleep(0);
    abort.abort();
    expect(await outcome).toEqual({ state: "none", reason: "cancelled" });
    expect(probeSignal?.aborted).toBe(true);
    probe.resolve();
    await Bun.sleep(0);
    expect(calls.pick).toHaveLength(0);
  });

  test("an owner or task change meanwhile ends as cancelled, its answer unused", async () => {
    let wanted = true;
    const afterProbe = run(
      { probe: async () => void (wanted = false) },
      { stillWanted: () => wanted },
    );
    expect(await afterProbe.outcome).toEqual({ state: "none", reason: "cancelled" });
    expect(afterProbe.calls.pick).toHaveLength(0);

    wanted = true;
    const afterPick = run(
      {
        pick: async () => {
          wanted = false;
          return "deep";
        },
      },
      { stillWanted: () => wanted },
    );
    expect(await afterPick.outcome).toEqual({ state: "none", reason: "cancelled" });
  });
});

const steer = (sessionId: string, connectionEpoch: number, commandId: string) => ({
  protocolVersion: 1,
  sessionId,
  provider: "openai",
  connectionEpoch,
  eventId: `event-${commandId}`,
  commandId,
  taskId: `task-${commandId}`,
  source: "desktop",
  ingestionPolicy: "eligible",
  createdAt: "2026-12-12T00:00:00.000Z",
  type: "TaskSteer",
  payload: { instruction: "Plan the trip" },
});

describe("schema 49", () => {
  test("adds the table to a populated ledger; old tasks have no choice, new ones get one, deletion takes them", () => {
    const root = mkdtempSync(join(tmpdir(), "overseer-task-effort-"));
    const path = join(root, "overseer.sqlite");
    let ledger = new Ledger(path);
    try {
      const first = ledger.beginConnection("session-1", "openai", "desktop");
      ledger.commitCommand(steer("session-1", first, "before"));
      ledger.database.exec("DROP TABLE task_effort_choices; PRAGMA user_version = 48");
      ledger.close();

      ledger = new Ledger(path);
      expect(ledger.database.query("PRAGMA user_version").get()).toEqual({
        user_version: SCHEMA_VERSION,
      });
      expect(ledger.taskDispatchForCommand("before")?.state).toBe("pending");
      let choices = new TaskEffortChoices(ledger.database);
      // A task from before the upgrade has no choice, and none is invented for it.
      expect(choices.lookup("before")).toBeUndefined();
      expect(choices.abandonUnsettled()).toBe(0);

      const deep = { state: "chosen", name: "deep", modelId: "gpt-brain", effort: "high" } as const;
      expect(
        choices.reserve({ commandId: "before", sessionId: "session-1", taskId: "task-before" }),
      ).toBe(true);
      expect(choices.settle("before", deep)).toBe(true);
      // One task is open at a time: the first ends before the next is submitted.
      ledger.appendTaskEvent(
        "before",
        {
          eventId: "before-failed",
          source: "operator",
          ingestionPolicy: "eligible",
          type: "TaskFailed",
          payload: { code: "operator_unavailable", message: "Not sent", retryable: true },
        },
        "failed",
      );
      const second = ledger.beginConnection("session-2", "openai", "desktop");
      ledger.commitCommand(steer("session-2", second, "other"));
      expect(
        choices.reserve({ commandId: "other", sessionId: "session-2", taskId: "task-other" }),
      ).toBe(true);
      ledger.close();

      // Reopening is a no-op that keeps every row.
      ledger = new Ledger(path);
      choices = new TaskEffortChoices(ledger.database);
      expect(ledger.database.query("PRAGMA user_version").get()).toEqual({
        user_version: SCHEMA_VERSION,
      });
      expect(choices.lookup("before")).toEqual(deep);
      expect(choices.lookup("other")).toEqual({ state: "reserved" });

      const preview = ledger.createDeletionPreview("owner", {
        scope: { kind: "session", sessionId: "session-1" },
      });
      const { operation } = ledger.prepareDeletion(
        {
          ...steer("session-1", first, "delete-session"),
          ingestionPolicy: "exclude",
          type: "HistoryDeleteSession",
          payload: { targetSessionId: "session-1", confirmationToken: preview.confirmationToken },
        },
        "owner",
      );
      ledger.finalizeDeletion(operation.deletionOperationId);
      expect(ledger.database.query("SELECT command_id FROM task_effort_choices").all()).toEqual([
        { command_id: "other" },
      ]);
    } finally {
      ledger.close();
      rmSync(root, { force: true, recursive: true });
    }
  });
});
