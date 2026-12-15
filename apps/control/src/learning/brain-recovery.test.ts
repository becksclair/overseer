import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fixtureCredentials } from "@overseer/brain-operator/testing";
import {
  OperatorUnavailableError,
  type OperatorManagerContract,
} from "@overseer/operator-contract";
import { DEFAULT_VOICE_SETTINGS, type EventEnvelope } from "@overseer/protocol";
import { command, task } from "../brain-driver-fixture.ts";
import { reviewProvider } from "../learning-executor-fixture.ts";
import { Ledger } from "../ledger.ts";
import { brainFromEnvironment, DEFAULT_BRAIN_MODEL, OperatorDrivers } from "../operator-drivers.ts";
import { createOperatorRuntime } from "../runtime.ts";
import {
  findProceduresToolName as find,
  procedureDiscovery,
  PROCEDURE_DISCOVERY_PROMPT,
  readProcedureToolName as read,
} from "./discovery.ts";
import { listSkillRevisions } from "./maintenance.ts";
import type { NativeReviewPaths } from "./native-review.ts";
import { listSkills, readSkill, withWriteLock } from "./skill.ts";
import { cleanup, project } from "./test-fixture.ts";

afterEach(cleanup);

const question = "Check the current model and effort.";
const healthQuestion = "Check daemon health.";
const distinction = "saved session voice cannot establish";
const voice = "get_session_voice";
const model = "get_current_model";
const health = "get_daemon_health";
const tools = new Set([find, read, voice, model, health]);
const reply = "The requested model and effort were confirmed.";
const call = (name: string, args: object = {}) => ({ calls: [{ name, args }] });

function library(): NativeReviewPaths {
  const workspace = project();
  return {
    workspace,
    ledgerPath: join(workspace, "ledger.sqlite"),
    statePath: join(workspace, ".overseer-learning", "reviewed.sqlite"),
  };
}

// The fixture can only use the request Pi sends it. It has no access to the
// workspace, ledger or expected skill name. Identical discovery trials run before and
// after training. Only a matching listing and a usable procedure avoid the detour.
function offlineModel(mode: "discover" | "direct") {
  let remaining = 4;
  return reviewProvider((input) => {
    if (--remaining < 0) return;
    const result = input.findLast((item) => item.type === "function_call_output");
    if (!result) {
      // The desktop appends device context in a separate block.
      const content = input.findLast((item) => item.role === "user")?.content;
      const request = Array.isArray(content) ? content[0]?.text : content;
      if (request === healthQuestion) return call(health);
      if (request !== question) return;
      return mode === "discover" ? call(find, { task: "current model and effort" }) : call(voice);
    }
    const { output } = result;
    const match = /^<(untrusted_data_[0-9a-f]{32}) source="([^"]+)">(.+)<\/\1>$/s.exec(
      Array.isArray(output) ? output.map((part) => part.text).join("") : String(output),
    );
    if (!match) return;
    const [, , source, json] = match;
    const data = JSON.parse(json!);
    if (source === "operator-skill") {
      if (Array.isArray(data.procedures)) {
        const candidate = data.procedures.find((entry: { description: string }) =>
          /model and effort/i.test(entry.description),
        );
        return candidate ? call(read, { name: candidate.name }) : call(voice);
      }
      const step = /Use `(get_current_model|get_session_voice)`/.exec(data.procedure);
      return call(step?.[1] ?? voice);
    }
    if (source === "session-voice" && data.voice) return call(model);
    if (source === "current-model" && data.model === DEFAULT_BRAIN_MODEL && data.effort === "low")
      return { text: reply };
    if (
      source === "daemon" &&
      data.kind === "unavailable" &&
      data.reason === "There are no saved procedures"
    )
      return call(voice);
    if (source === "daemon" && data.ok === true) return { text: "The daemon responded." };
  });
}

async function until(ready: () => boolean, label: string) {
  const deadline = Date.now() + 3500;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("Missing " + label);
    await Bun.sleep(10);
  }
}

// Observe the real checkpoint. Do not initialize, recover or settle it from the test.
function reviewed(paths: NativeReviewPaths, source: string) {
  if (!existsSync(paths.statePath)) return false;
  using db = new Database(paths.statePath, { readonly: true });
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE name='reviewed'").get()) return false;
  return !!db
    .query(`
    SELECT 1 FROM reviewed WHERE source_ref = ?
      AND (SELECT count(*) FROM reviewed) = 1 AND NOT EXISTS (SELECT 1 FROM skill_writes)
  `)
    .get(source);
}

async function session(paths: NativeReviewPaths, id: string, mode: "discover" | "direct") {
  const provider = offlineModel(mode);
  const controller = new AbortController();
  const ledger = new Ledger(paths.ledgerPath, {
    ...DEFAULT_VOICE_SETTINGS,
    operator: {
      ...DEFAULT_VOICE_SETTINGS.operator,
      options: [{ id: "reasoningEffort", value: "low" }],
    },
  });
  ledger.operatorDriver = "brain";
  let t3Attempts = 0;
  const unavailable = async (): Promise<never> => {
    t3Attempts++;
    throw new OperatorUnavailableError("unreachable");
  };
  const t3: OperatorManagerContract = {
    create: unavailable,
    bind: unavailable,
    deleteTarget: unavailable,
    async discard() {},
    settleWhenIdle() {},
    async catalog() {
      return { providers: [] };
    },
    availability() {
      return { status: "unavailable", reason: "unreachable" };
    },
  };
  let runtime: Awaited<ReturnType<typeof createOperatorRuntime>> | undefined;
  let socket: WebSocket | undefined;
  const close = async () => {
    controller.abort();
    socket?.close();
    await runtime?.close();
    ledger.close();
    await provider.stop();
  };
  try {
    const brain = brainFromEnvironment(
      {
        OVERSEER_BRAIN_CREDENTIALS: await fixtureCredentials(),
        OVERSEER_BRAIN_BASE_URL: provider.baseUrl.replace(/\/codex$/, ""),
      },
      ledger.brainTranscripts.transcripts,
      undefined,
      (sessionId) => ledger.personaSnapshot(sessionId),
      undefined,
      true,
    );
    runtime = await createOperatorRuntime({
      ledger,
      operators: new OperatorDrivers(t3, brain, (sessionId, generation) =>
        ledger.operatorGenerationDriver(sessionId, generation),
      ),
      brainCredentialsConfigured: true,
      authenticate: () => ({ kind: "admin", ownedDesktop: true }),
      procedureDiscovery: procedureDiscovery(paths.workspace),
      nativeLearning: { paths, signal: controller.signal },
    });
    let epoch = 0;
    let rejected = false;
    const received: EventEnvelope[] = [];
    const url = `ws://127.0.0.1:${runtime.port}/v1/control`;
    let duplicate: string | undefined;
    async function connect(type: "start" | "resume") {
      const previous = epoch;
      socket?.close();
      const client = new WebSocket(url);
      socket = client;
      client.addEventListener("open", () =>
        client.send(JSON.stringify({ type, owner: "desktop", sessionId: id, provider: "openai" })),
      );
      client.addEventListener("message", ({ data }) => {
        const message = JSON.parse(String(data));
        if (message.type === "session") epoch = message.connectionEpoch;
        if (message.type === "event") received.push(message.event);
        if (message.type === "command" && message.duplicate) duplicate = message.commandId;
        if (message.type === "error") rejected = true;
      });
      await until(() => epoch > previous || rejected, "local desktop session");
      expect(rejected).toBe(false);
      return client;
    }
    let client = await connect("start");
    let serial = 0;
    return {
      async [Symbol.asyncDispose]() {
        await close();
        expect(t3Attempts).toBe(0);
      },
      requests: provider.requests,
      accepted: () => received.filter((e) => e.type === "TaskAccepted").length,
      async invalidate(change: "reset" | "reconnect") {
        if (change === "reconnect") {
          client = await connect("resume");
          return;
        }
        client.send(
          JSON.stringify({
            ...command(id, epoch, "reset"),
            type: "SessionReset",
            payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
          }),
        );
        await until(
          () => ledger.operatorGeneration(id)?.threadGeneration === 2,
          "reset generation",
        );
      },
      async ask(instruction: string) {
        const commandId = id + "-task-" + ++serial;
        const frame = JSON.stringify(task(id, epoch, commandId, instruction));
        client.send(frame);
        const forCommand = (row: EventEnvelope) => row.commandId === commandId;
        await until(
          () =>
            rejected ||
            received.some(
              (e) =>
                forCommand(e) && ["TaskCompleted", "TaskFailed", "TaskCancelled"].includes(e.type),
            ),
          "foreground terminal event",
        );
        expect(rejected).toBe(false);
        const rows = received.filter(forCommand);
        const durable = () => ledger.replay(id, 0).events.filter(forCommand);
        expect(rows.map((row) => row.sequence)).toEqual(durable().map((row) => row.sequence));
        expect(
          /untrusted_data_|saved session voice cannot establish|kate-learning/.test(
            JSON.stringify([rows, durable()]),
          ),
        ).toBe(false);
        const completed = rows.find((e) => e.type === "TaskCompleted");
        if (!completed) throw new Error("Synthetic foreground task did not complete");
        const actions = rows.flatMap((row) => {
          if (row.type !== "TaskProgress") return [];
          const name = row.payload.message;
          return [tools.has(name) ? name : "unexpected progress"];
        });
        const stamps = ledger.database
          .query<{ tool: string; source_ref: string }, [string]>(
            "SELECT tool, source_ref FROM brain_learning_actions WHERE dispatch_id=? ORDER BY tool",
          )
          .all(commandId);
        const stamped = stamps.map((row) => row.tool);
        const checkpoint = () => stamps.length > 0 && reviewed(paths, stamps[0]!.source_ref);
        async function replay() {
          client.send(frame);
          await until(() => duplicate === commandId || rejected, "duplicate command receipt");
          expect(rejected).toBe(false);
          expect(durable().length).toBe(rows.length);
        }
        return {
          actions,
          stamped,
          summary: completed.payload.summary,
          policy: completed.ingestionPolicy,
          replay,
          checkpoint,
        };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

test("a verified detour teaches a fresh Brain session which check answers the same request", async () => {
  const paths = library();
  let checkpoint: () => boolean;
  {
    // Even an empty library search must leave the following diagnostic reads eligible.
    expect((await listSkills(paths.workspace)).length).toBe(0);
    await using training = await session(paths, "training", "discover");
    const corrected = await training.ask(question);
    expect(JSON.stringify(training.requests[0]).includes(PROCEDURE_DISCOVERY_PROMPT)).toBe(true);
    expect(corrected.actions).toEqual([find, voice, model]);
    expect(corrected.stamped).toEqual([find, model, voice]);
    expect(corrected.summary === reply).toBe(true);
    checkpoint = corrected.checkpoint;
    await until(checkpoint, "automatic recovery checkpoint");
    await corrected.replay();
    const repeat = await training.ask("Kate, learn that");
    expect(repeat.summary).toBe("I reviewed that task. There’s nothing new to save.");
    expect(repeat.policy).toBe("exclude");
    expect(training.requests.length).toBe(4);
  }

  const skills = await listSkills(paths.workspace);
  expect(skills.length).toBe(1);
  const skill = skills[0]!;
  expect(skill.learned).toBe(true);
  const saved = await readSkill(paths.workspace, skill.name);
  expect(saved.content?.includes(model)).toBe(true);
  expect(saved.content?.includes(distinction)).toBe(true);
  for (const marker of [
    voice,
    question,
    reply,
    "training-task-",
    DEFAULT_BRAIN_MODEL,
    "untrusted_data_",
  ])
    expect(saved.content?.includes(marker)).toBe(false);

  for (const id of ["fresh", "again"]) {
    await using fresh = await session(paths, id, "discover");
    const result = await fresh.ask(question);
    expect(result.actions).toEqual([find, read, model]);
    expect(result.stamped).toEqual([]);
    expect(result.summary === reply).toBe(true);
    expect(fresh.requests.length).toBe(4);
    const sent = (i: number, marker: string) => JSON.stringify(fresh.requests[i]).includes(marker);
    expect(sent(0, PROCEDURE_DISCOVERY_PROMPT)).toBe(true);
    expect(sent(0, skill.name)).toBe(false);
    expect(sent(1, skill.description)).toBe(true);
    expect(sent(1, distinction)).toBe(false);
    expect(sent(2, distinction)).toBe(true);
    expect(sent(3, "kate-learning")).toBe(false);
    expect(checkpoint()).toBe(true);
  }
  expect((await readSkill(paths.workspace, skill.name)).sha256 === saved.sha256).toBe(true);
  expect((await listSkillRevisions(paths.workspace, skill.name)).length).toBe(1);
}, 20_000);

test("typed learn that saves the previous verified read without a second Pi dispatch", async () => {
  const paths = library();
  await using local = await session(paths, "explicit", "direct");
  const result = await local.ask(healthQuestion);
  expect(result.actions).toEqual([health]);
  expect(result.stamped).toEqual([health]);
  expect(local.requests.length).toBe(2);
  expect(result.checkpoint()).toBe(false);
  const learned = await local.ask("Kate, learn that");
  expect(/sav|learn|updat/i.test(learned.summary ?? "")).toBe(true);
  expect(learned.policy).toBe("exclude");
  expect(learned.stamped).toEqual([]);
  await learned.replay();
  const repeated = await local.ask("Kate, learn that");
  expect(repeated.policy).toBe("exclude");
  expect(repeated.stamped).toEqual([]);
  expect(/couldn't find|no (new |eligible )?procedure/i.test(repeated.summary ?? "")).toBe(true);
  expect(local.requests.length).toBe(2);
  await until(result.checkpoint, "explicit checkpoint");
  const skills = await listSkills(paths.workspace);
  expect(skills.length).toBe(1);
  const saved = await readSkill(paths.workspace, skills[0]!.name);
  expect(saved.content?.includes(health)).toBe(true);
  expect((await listSkillRevisions(paths.workspace, saved.name)).length).toBe(1);
}, 10_000);

const version = (db: Database) =>
  db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;

test("learn that while recovery is publishing reports one completed review", async () => {
  const paths = library();
  await using local = await session(paths, "immediate", "direct");
  const pending = await withWriteLock(paths.workspace, 0, async () => {
    const corrected = await local.ask(question);
    await until(
      () => existsSync(join(paths.workspace, ".agents", "skills", "check-current-model")),
      "proactive review",
    );
    const followup = local.ask("Kate, learn that");
    await until(() => local.accepted() === 2, "explicit review accepted");
    return { followup, corrected };
  });
  expect((await pending.followup).summary).toBe(
    "I reviewed that task. There’s nothing new to save.",
  );
  expect(pending.corrected.checkpoint()).toBe(true);
  expect(await listSkillRevisions(paths.workspace, "check-current-model")).toHaveLength(1);
});

test.each(["reset", "reconnect"] as const)(
  "a %s while proactive review waits for the write lock invalidates the original owner",
  async (change) => {
    const paths = library();
    await using local = await session(paths, "stale", "direct");
    let before = 0;
    using observer = await withWriteLock(paths.workspace, 0, async () => {
      const corrected = await local.ask(question);
      expect(corrected.stamped).toEqual([model, voice]);
      const target = join(paths.workspace, ".agents", "skills", "check-current-model");
      await until(() => existsSync(target), "pending proactive write");
      await local.invalidate(change);
      if (change === "reconnect") await corrected.replay();
      const db = new Database(paths.statePath, { readonly: true });
      before = version(db);
      return db;
    });

    // The writer records its intent and withdraws it when the owner check fails.
    // Observe the database change so a still-blocked writer cannot give a false pass.
    await until(() => version(observer) !== before, "proactive publication attempt");
    expect(
      observer.query("SELECT 1 FROM skill_writes UNION ALL SELECT 1 FROM reviewed").get(),
    ).toBeNull();
    expect((await listSkills(paths.workspace)).length).toBe(0);
    expect(local.requests.length).toBe(3);
  },
  10_000,
);
