/** Disposable, serial trials. No daemon.env, receipts, capture workers, personal tools or background jobs. */
import { randomInt } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Ledger, type OperatorBinding } from "../apps/control/src/ledger.ts";
import {
  brainFromEnvironment,
  OperatorDrivers,
  type OperatorDriver,
} from "../apps/control/src/operator-drivers.ts";
import { createOperatorRuntime } from "../apps/control/src/runtime.ts";
import { createCodingWorkerLane } from "../apps/control/src/worker-lane.ts";
import { FIREWORKS_BRAIN_MODEL } from "../packages/brain-operator/src/index.ts";
import { DEFAULT_VOICE_SETTINGS } from "../packages/protocol/src/index.ts";
import { brainMeter, Meter } from "./comparison-meter.ts";
import {
  assertDisconnected,
  connectStock,
  matchesStock,
  scratch,
  stock,
  worker,
} from "./comparison-stock.ts";
import { syntheticClip, voiceTrial } from "./comparison-voice.ts";
import { measureTextTurn } from "./trial-text-timing.ts";

type Projects = Awaited<ReturnType<typeof connectStock>>;
type Runtime = Awaited<ReturnType<typeof createOperatorRuntime>>;
export type Session = {
  runtime: Runtime;
  ledger: Ledger;
  sessionId: string;
  connectionEpoch: number;
  authorization: string;
};

const edit =
  "In this temporary directory only, change only answer.js from export default 1; to export default 2; and stop. No other files, network, connectors, tools outside this directory, or delegation.";

export function routeVerified(driver: OperatorDriver, b?: OperatorBinding) {
  if (!b || b.agent !== driver || b.threadGeneration !== 1 || b.contextEpoch !== 1) return false;
  let options;
  try {
    options = JSON.parse(b.variant);
  } catch {
    return false;
  }
  if (!Array.isArray(options) || !options.every((option) => option?.id)) return false;
  return driver === "brain"
    ? b.providerId === "fireworks" &&
        b.modelId === FIREWORKS_BRAIN_MODEL &&
        options.length === 1 &&
        options[0].id === "reasoningEffort" &&
        options[0].value === "high"
    : matchesStock({ instanceId: b.providerId, model: b.modelId, options });
}

export function paired(round: number): OperatorDriver[] {
  return round % 2 === 0 ? ["brain", "t3"] : ["t3", "brain"];
}

export function questions(n: number, code: number) {
  return [
    {
      name: "arithmetic",
      instruction: `Synthetic arithmetic. Remember ${code} for my next question in this conversation only. No tools or saved memory. What is 17 times ${n + 11}? Answer with digits only.`,
      expectedAnswer: String(17 * (n + 11)),
    },
    {
      name: "context",
      instruction:
        "Without tools or saved memory, give the number I asked you to remember in this conversation. Digits only.",
      expectedAnswer: String(code),
    },
    {
      name: "watch",
      instruction:
        "Check the active watch rules for this synthetic session using list_watch_rules or, if unavailable, only cat rules.json in this directory. Return only the count as digits.",
      expectedAnswer: String(n),
    },
  ];
}

async function start(runtime: Runtime, sessionId: string, authorization: string) {
  const Socket = WebSocket as unknown as new (
    url: string,
    options: Bun.WebSocketOptions,
  ) => WebSocket;
  const socket = new Socket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
    headers: { authorization },
  });
  const ready = Promise.withResolvers<number>();
  const timer = setTimeout(() => ready.reject(new Error("Session timeout")), 5000);
  socket.addEventListener("open", () =>
    socket.send(JSON.stringify({ type: "start", sessionId, provider: "openai", owner: "desktop" })),
  );
  socket.addEventListener("message", ({ data }) => {
    const f = JSON.parse(String(data));
    if (f.type === "event" && f.event.type === "SessionReady" && f.event.sessionId === sessionId)
      ready.resolve(f.event.connectionEpoch);
    if (f.type === "error") ready.reject(new Error("Session rejected"));
  });
  try {
    return { socket, connectionEpoch: await ready.promise };
  } catch (e) {
    socket.close();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function arm(
  projects: Projects,
  meter: Meter,
  driver: OperatorDriver,
  n: number,
  code: number,
  mode: "text" | "coding" | "voice",
  clip?: string,
) {
  const { client, manager } = projects.arm();
  const ledger = new Ledger(":memory:", {
    ...DEFAULT_VOICE_SETTINGS,
    operator: {
      ...DEFAULT_VOICE_SETTINGS.operator,
      provider_instance_id: stock.instanceId,
      model: stock.model,
      options: stock.options,
    },
  });
  ledger.operatorDriver = driver;
  const brain = brainFromEnvironment(
    {
      OVERSEER_BRAIN_MODEL: FIREWORKS_BRAIN_MODEL,
      OVERSEER_FIREWORKS_KEY_FILE: process.env.OVERSEER_FIREWORKS_KEY_FILE,
    },
    ledger.brainTranscripts.transcripts,
    undefined,
    (id) => ledger.personaSnapshot(id),
  );
  const sessionId = crypto.randomUUID();
  const authorization = "Bearer " + crypto.randomUUID();
  const transport = globalThis.fetch;
  const wire = brainMeter(meter, transport);
  const host = await manager.codingWorkerHost({ ...worker, projectId: projects.coding.id });
  let launches = 0;
  let job: string | undefined;
  const lane = createCodingWorkerLane({
    ledger,
    host: {
      ...host,
      async launch(...args) {
        if (++launches !== 1 || mode !== "coding") throw new Error("Unrequested coding");
        return (job = await host.launch(...args));
      },
      async send(id, text, ...args) {
        assertDisconnected();
        if (id !== job || text !== edit) throw new Error("Unexpected worker task");
        await host.send(id, text, ...args);
      },
    },
  });
  let runtime: Runtime | undefined;
  let socket: WebSocket | undefined;
  const file = join(projects.coding.path, "answer.js");
  try {
    await lane.start();
    const voice = mode === "voice" ? voiceTrial(meter, transport, () => runtime!) : undefined;
    // Pi resolves global fetch at send time. Install this only in the dedicated
    // CLI process, after stock and Live captured their separate transports.
    globalThis.fetch = wire.fetcher;
    runtime = await createOperatorRuntime({
      ledger,
      operators: new OperatorDrivers(manager, brain, (id, g) =>
        ledger.operatorGenerationDriver(id, g),
      ),
      authenticate: (r) =>
        r.headers.get("authorization") === authorization
          ? { kind: "admin", ownedDesktop: true }
          : false,
      backgroundChecksEnabled: false,
      codingWorkers: lane,
      openAiRealtime: voice?.gateway,
      onError: () => {},
    });
    const rules = Array.from({ length: n }, (_, i) =>
      runtime!.watchRules.addRule({ name: "Synthetic " + i, action: "badge" }),
    );
    writeFileSync(join(projects.operator.path, "rules.json"), JSON.stringify(rules));
    const connection = await start(runtime, sessionId, authorization);
    socket = connection.socket;
    const { connectionEpoch } = connection;
    if (ledger.operatorGeneration(sessionId)?.driver !== driver)
      throw new Error("Wrong generation");
    function effects() {
      const binding = ledger.operatorBinding(sessionId);
      const messages = ledger.database
        .query<{ n: number }, []>(
          "SELECT count(*) n FROM brain_transcript_entries WHERE kind='message' AND json_extract(payload,'$.message.role')='toolResult' AND json_extract(payload,'$.message.toolName')='list_watch_rules' AND NOT json_extract(payload,'$.message.isError')",
        )
        .get()!;
      return {
        route:
          ledger.operatorGeneration(sessionId)?.driver === driver &&
          routeVerified(driver, binding) &&
          (driver === "t3"
            ? binding?.opencodeSessionId === client.thread && !wire.attempts
            : !client.thread && wire.attempts > 0),
        watchReads: driver === "brain" ? messages.n : client.commands.size,
        unchanged:
          JSON.stringify(runtime!.watchRules.listRules()) === JSON.stringify(rules) &&
          readFileSync(join(projects.operator.path, "rules.json"), "utf8") ===
            JSON.stringify(rules),
        launches,
      };
    }
    if (voice && clip) {
      const { since, report } = await voice.run(
        { runtime, ledger, sessionId, connectionEpoch, authorization },
        driver,
        n,
        clip,
      );
      const effect = effects();
      console.log(
        JSON.stringify({
          name: "voice",
          driver,
          n,
          ...report,
          ...(await wire.telemetry(0, since)),
          pollTextMs: client.pollAt ? Math.round(client.pollAt - since) : null,
          ...effect,
          micros: meter.micros,
        }),
      );
      if (!report.confirmed || !effect.route || !effect.unchanged)
        throw new Error("Unverified trial");
      return;
    }
    const turns =
      mode === "coding"
        ? [
            {
              name: "before",
              instruction: "What is six plus two? Return only the digit. No tools.",
              expectedAnswer: "8",
            },
            {
              name: "coding",
              instruction: `Call delegate_coding exactly once with the following task verbatim. Return only 1 when dispatched. Task: ${edit}`,
              expectedAnswer: "1",
            },
          ]
        : questions(n, code);
    if (mode === "coding") writeFileSync(file, "export default 1;\n", { flag: "wx" });
    for (const turn of turns) {
      const from = wire.attempts;
      const startAt = performance.now();
      let completedMs: number | undefined;
      const answers: boolean[] = [];
      const observe = (message: MessageEvent) => {
        const { event, replay } = JSON.parse(String(message.data));
        if (replay || event?.sessionId !== sessionId || event.source !== "operator") return;
        if (event.type === "AssistantTurnFinal")
          answers.push(event.payload.text.trim() === turn.expectedAnswer);
        if (event.type === "TaskCompleted") completedMs = Math.round(performance.now() - startAt);
      };
      socket.addEventListener("message", observe);
      const result = await measureTextTurn(socket, ledger, {
        ...turn,
        sessionId,
        connectionEpoch,
        driver,
        threadGeneration: 1,
        contextEpoch: 1,
        afterSequence: ledger.replay(sessionId, 0).events.at(-1)!.sequence,
        timeoutMs: 60_000,
      });
      socket.removeEventListener("message", observe);
      const stats = await wire.telemetry(from, startAt);
      const effect = effects();
      console.log(
        JSON.stringify({
          name: turn.name,
          n,
          ...result,
          ...stats,
          pollTextMs: client.pollAt === undefined ? null : Math.round(client.pollAt - startAt),
          ...effect,
          completedMs,
          finalExact: answers.at(-1),
          replies: answers.length,
          micros: meter.micros,
        }),
      );
      if (!effect.route || !effect.unchanged) throw new Error("Unexpected route or effect");
      if (!["matched", "mismatch"].includes(result.outcome)) break;
    }
    if (mode === "coding") {
      const end = performance.now() + 60_000;
      let state = job ? await host.read(job) : undefined;
      while (state?.running && performance.now() < end) {
        await Bun.sleep(500);
        state = await host.read(job!);
      }
      if (job && state?.running) await host.interrupt(job, crypto.randomUUID());
      console.log(
        JSON.stringify({
          name: "effect",
          launches,
          worker: worker.model,
          completed: state?.status === "completed",
          changed: readFileSync(file, "utf8").trim() === "export default 2;",
        }),
      );
    }
  } finally {
    socket?.close();
    lane[Symbol.dispose]();
    try {
      await runtime?.close();
    } finally {
      globalThis.fetch = transport;
      await brain.manager.close();
      ledger.close();
    }
  }
}

async function run() {
  const mode = process.argv[3];
  if (
    process.argv.length !== 4 ||
    process.argv[2] !== "--live" ||
    (mode !== "text" && mode !== "coding" && mode !== "voice")
  )
    throw new Error("Invalid arguments");
  if (!process.env.OVERSEER_FIREWORKS_KEY_FILE) throw new Error("Missing credentials");
  await using projects = await connectStock();
  using meter = new Meter(join(scratch, "spend.sqlite"));
  try {
    const clip = mode === "voice" ? syntheticClip(projects.root) : undefined;
    if (mode === "coding") return await arm(projects, meter, "brain", 1, 0, mode);
    for (const [index, n] of (mode === "voice" ? [0, 1] : [1, 3]).entries()) {
      const code = randomInt(100000, 1000000);
      for (const driver of paired(index)) await arm(projects, meter, driver, n, code, mode, clip);
    }
  } finally {
    console.log(JSON.stringify({ micros: meter.micros }));
  }
}

if (import.meta.main)
  run().catch((e) => {
    console.error(
      "Comparison unavailable",
      e instanceof Error
        ? (e.stack?.match(/comparison(?:-\w+)?\.ts:\d+/u)?.[0] ?? "setup")
        : "unknown",
    );
    process.exitCode = 1;
  });
