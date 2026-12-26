import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fixtureCredentials } from "@overseer/brain-operator/testing";
import {
  type OperatorAvailability,
  OperatorUnavailableError,
  type OperatorManagerContract,
} from "@overseer/operator-contract";
import { DEFAULT_VOICE_SETTINGS, type EventEnvelope } from "@overseer/protocol";
import { command, task } from "../brain-driver-fixture.ts";
import { reviewProvider } from "../learning-executor-fixture.ts";
import { Ledger } from "../ledger.ts";
import { brainFromEnvironment, DEFAULT_BRAIN_MODEL, OperatorDrivers } from "../operator-drivers.ts";
import { FakePhoneRealtime } from "../phone-runtime-fixture.ts";
import { createOperatorRuntime } from "../runtime.ts";
import {
  findProceduresToolName as find,
  procedureDiscovery,
  PROCEDURE_DISCOVERY_PROMPT,
  readProcedureToolName as read,
} from "./discovery.ts";
import {
  learnFromPreviousToolName as learn,
  markCorrectionToolName as mark,
} from "./brain-learning-tools.ts";
import { listSkillRevisions } from "./maintenance.ts";
import type { NativeReviewPaths } from "./native-review.ts";
import { listSkills, readSkill, withWriteLock } from "./skill.ts";
import { cleanup, project } from "./test-fixture.ts";
import { until } from "@overseer/test-support";

afterEach(cleanup);

const question = "Is the operator available yet?";
const healthQuestion = "Check daemon health.";
const recheck = "at most once";
const voice = "get_session_voice";
const model = "get_current_model";
const health = "get_daemon_health";
const tools = new Set([find, read, voice, model, health, learn, mark]);
const voiceQuestion = "What are you running on today?";
const correction = `No, that is the voice. ${"I meant what does the thinking behind it, and how hard it thinks. ".repeat(5)}`;
const learnRequest = "Kate, learn that";
const nothingNew = "status:unchanged";
const reply = "An operator is available.";
// The daemon's passive snapshots while the operator connects, then once it is ready.
const connecting = (): OperatorAvailability[] => [
  { status: "connecting" },
  { status: "available" },
];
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
  let remaining = 8;
  return reviewProvider((input) => {
    if (--remaining < 0) return;
    // The desktop appends device context in a separate block.
    const asked = input.findLastIndex((item) => item.role === "user");
    const content = input[asked]?.content;
    const request = Array.isArray(content) ? content[0]?.text : content;
    // Only an output after the owner's latest request belongs to this turn.
    const answered = input.findLastIndex((item) => item.type === "function_call_output");
    const result = answered > asked ? input[answered] : undefined;
    if (!result) {
      // A stand-in for the Brain reading the owner's request; the runtime itself parses nothing.
      if (request === learnRequest) return call(learn);
      if (request === healthQuestion) return call(health);
      if (request === voiceQuestion) return call(voice);
      if (request === correction) return call(mark, { previousRead: voice });
      if (request !== question) return;
      return mode === "discover" ? call(find, { task: "operator availability" }) : call(health);
    }
    const { output } = result;
    const text = Array.isArray(output) ? output.map((part) => part.text).join("") : String(output);
    if (request === correction && text.includes("correction-recorded")) return call(model);
    if (request === correction || request === voiceQuestion) return { text: "Noted." };
    const match = /^<(untrusted_data_[0-9a-f]{32}) source="([^"]+)">(.+)<\/\1>$/s.exec(text);
    if (!match) return;
    const [, , source, json] = match;
    const data = JSON.parse(json!);
    if (request === learnRequest)
      return { text: typeof data.status === "string" ? `status:${data.status}` : "Not saved." };
    if (source === "operator-skill") {
      if (Array.isArray(data.procedures)) {
        const candidate = data.procedures.find((entry: { description: string }) =>
          /daemon health/i.test(entry.description),
        );
        return candidate ? call(read, { name: candidate.name }) : call(health);
      }
      const step = /Use `(get_daemon_health)`/.exec(data.procedure);
      return call(step?.[1] ?? health);
    }
    if (
      source === "daemon" &&
      data.kind === "unavailable" &&
      data.reason === "There are no saved procedures"
    )
      return call(health);
    if (source === "daemon" && data.ok === true) {
      if (request !== question) return { text: "The daemon responded." };
      // The fixture rechecks without being told to, as a model could. A procedure says to.
      if (data.operator?.status === "connecting") return call(health);
      if (data.operator?.status === "available") return { text: reply };
    }
  });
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

async function session(
  paths: NativeReviewPaths,
  id: string,
  mode: "discover" | "direct",
  snapshots: OperatorAvailability[] = [],
  /** Something private was said last on a call that goes on. */
  isAfterPrivate = false,
) {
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
    const operators = new OperatorDrivers(t3, brain, (sessionId, generation) =>
      ledger.operatorGenerationDriver(sessionId, generation),
    );
    const live = operators.availabilitySnapshot.bind(operators);
    operators.availabilitySnapshot = () => snapshots.shift() ?? live();
    runtime = await createOperatorRuntime({
      ledger,
      operators,
      authenticate: () => ({ kind: "admin", ownedDesktop: true }),
      procedureDiscovery: procedureDiscovery(paths.workspace),
      nativeLearning: { paths, signal: controller.signal },
      ...(isAfterPrivate && {
        openAiRealtime: Object.assign(new FakePhoneRealtime(), { lastHiddenReply: () => ({}) }),
      }),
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
          /untrusted_data_|at most once|kate-learning/.test(JSON.stringify([rows, durable()])),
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

test("a verified readiness recheck teaches a fresh Brain session to recheck once", async () => {
  const paths = library();
  let checkpoint: () => boolean;
  {
    // Even an empty library search must leave the following diagnostic reads eligible.
    expect((await listSkills(paths.workspace)).length).toBe(0);
    await using training = await session(paths, "training", "discover", connecting());
    const recovered = await training.ask(question);
    expect(JSON.stringify(training.requests[0]).includes(PROCEDURE_DISCOVERY_PROMPT)).toBe(true);
    expect(recovered.actions).toEqual([find, health, health]);
    expect(recovered.stamped).toEqual([find, health + ":pending", health + ":ready"]);
    expect(recovered.summary === reply).toBe(true);
    checkpoint = recovered.checkpoint;
    await until(checkpoint, "automatic recovery checkpoint");
    await recovered.replay();
    const repeat = await training.ask(learnRequest);
    expect(repeat.actions).toEqual([learn]);
    expect(repeat.summary).toBe(nothingNew);
    expect(repeat.stamped).toEqual([]);
    expect(training.requests.length).toBe(6);
  }

  const skills = await listSkills(paths.workspace);
  expect(skills.length).toBe(1);
  const skill = skills[0]!;
  expect(skill.learned).toBe(true);
  const saved = await readSkill(paths.workspace, skill.name);
  expect(saved.content?.includes(health)).toBe(true);
  expect(saved.content?.includes(recheck)).toBe(true);
  for (const marker of [
    voice,
    model,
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
    expect(result.actions).toEqual([find, read, health]);
    expect(result.stamped).toEqual([]);
    expect(result.summary === reply).toBe(true);
    expect(fresh.requests.length).toBe(4);
    const sent = (i: number, marker: string) => JSON.stringify(fresh.requests[i]).includes(marker);
    expect(sent(0, PROCEDURE_DISCOVERY_PROMPT)).toBe(true);
    expect(sent(0, skill.name)).toBe(false);
    expect(sent(1, skill.description)).toBe(true);
    expect(sent(1, recheck)).toBe(false);
    expect(sent(2, recheck)).toBe(true);
    expect(sent(3, "kate-learning")).toBe(false);
    expect(checkpoint()).toBe(true);
  }
  expect((await readSkill(paths.workspace, skill.name)).sha256 === saved.sha256).toBe(true);
  expect((await listSkillRevisions(paths.workspace, skill.name)).length).toBe(1);
});

test("the Brain's learning tool saves the previous verified read and never reviews itself", async () => {
  const paths = library();
  await using local = await session(paths, "explicit", "direct");
  const result = await local.ask(healthQuestion);
  expect(result.actions).toEqual([health]);
  expect(result.stamped).toEqual([health + ":ready"]);
  expect(local.requests.length).toBe(2);
  expect(result.checkpoint()).toBe(false);
  const learned = await local.ask(learnRequest);
  expect(learned.actions).toEqual([learn]);
  expect(learned.summary).toBe("status:saved");
  expect(learned.stamped).toEqual([]);
  await learned.replay();
  // The task before this one is the first learning request, which is never evidence.
  const repeated = await local.ask(learnRequest);
  expect(repeated.stamped).toEqual([]);
  expect(repeated.summary).toBe("status:no-eligible");
  expect(local.requests.length).toBe(6);
  await until(result.checkpoint, "explicit checkpoint");
  const skills = await listSkills(paths.workspace);
  expect(skills.length).toBe(1);
  const saved = await readSkill(paths.workspace, skills[0]!.name);
  expect(saved.content?.includes(health)).toBe(true);
  expect((await listSkillRevisions(paths.workspace, saved.name)).length).toBe(1);
});

test("words from a call that come along keep a typed request out of learning, and it is told so", async () => {
  const paths = library();
  await using local = await session(paths, "private", "direct", [], true);
  expect((await local.ask(healthQuestion)).stamped).toEqual([]);
  const refused = await local.ask(learnRequest);
  expect(refused.actions).toEqual([learn]);
  expect(refused.summary).toBe("Not saved.");
  expect(JSON.stringify(local.requests.at(-1))).toContain("Nothing was learned or recorded");
  expect(await listSkills(paths.workspace)).toEqual([]);
});

test("a correction is learned from however long it is", async () => {
  expect(correction.length).toBeGreaterThan(300);
  const paths = library();
  await using local = await session(paths, "correction", "direct");
  await local.ask(voiceQuestion);
  const corrected = await local.ask(correction);
  expect(corrected.actions).toEqual([mark, model]);
  // This waits for the review of the correction, which must have left nothing to save.
  expect((await local.ask(learnRequest)).summary).toBe(nothingNew);
  const [skill] = await listSkills(paths.workspace);
  const { content } = await readSkill(paths.workspace, skill!.name);
  expect(content).toContain("saved session voice cannot establish");
  expect(content).not.toContain("thinking behind it");
});

const version = (db: Database) =>
  db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;

test("learn that while recovery is publishing reports one completed review", async () => {
  const paths = library();
  await using local = await session(paths, "immediate", "direct", connecting());
  const pending = await withWriteLock(paths.workspace, 0, async () => {
    const recovered = await local.ask(question);
    await until(
      () => existsSync(join(paths.workspace, ".agents", "skills", "check-daemon-health")),
      "proactive review",
    );
    const followup = local.ask(learnRequest);
    await until(() => local.accepted() === 2, "explicit review accepted");
    return { followup, recovered };
  });
  expect((await pending.followup).summary).toBe(nothingNew);
  expect(pending.recovered.checkpoint()).toBe(true);
  expect(await listSkillRevisions(paths.workspace, "check-daemon-health")).toHaveLength(1);
});

test.each(["reset", "reconnect"] as const)(
  "a %s while proactive review waits for the write lock invalidates the original owner",
  async (change) => {
    const paths = library();
    await using local = await session(paths, "stale", "direct", connecting());
    let before = 0;
    using observer = await withWriteLock(paths.workspace, 0, async () => {
      const recovered = await local.ask(question);
      expect(recovered.stamped).toEqual([health + ":pending", health + ":ready"]);
      const target = join(paths.workspace, ".agents", "skills", "check-daemon-health");
      await until(() => existsSync(target), "pending proactive write");
      await local.invalidate(change);
      if (change === "reconnect") await recovered.replay();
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
);
