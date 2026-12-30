/**
 * Has the real model work by itself on things where the opening hours of invented places matter: as a
 * goal that is due, as a message from a friend that wakes her, and as a helper with a job. It shows for
 * each whether the hours were found on Google Maps, how long it took, and what reached the owner or the
 * one who gave the job. Whether that is right is for whoever reads it.
 *
 * The instructions, the tools for places and all that runs the work are the daemon's own. Google, the
 * web and the JavaScript session are the stand-ins of `opening-hours-eval.ts`. This process reaches
 * nobody but Anthropic, and no helper reads a file of this computer.
 *
 * Usage: OVERSEER_VOICE_PURPOSE="…" OVERSEER_ANTHROPIC_CREDENTIALS=<file>
 *   bun scripts/opening-hours-alone-eval.ts [--on goal]... [--no-google] [--limit 1]
 *   [--model claude-sonnet-5-6] [--effort medium] [--books <file>] [--out <file>]
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { BrainSubagentCoordinator } from "../apps/control/src/brain-subagents.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import { exchange, startSession } from "../apps/control/src/main-conversation-fixture.ts";
import { considerMessages } from "../apps/control/src/message-runner.ts";
import { fakeSessions } from "../apps/control/src/node-repl-fixture.ts";
import type { NodeReplSessions } from "../apps/control/src/node-repl-worker.ts";
import { objectiveLookups } from "../apps/control/src/objective-lookups.ts";
import { brainObjectiveRunner } from "../apps/control/src/objective-runner.ts";
import { ObjectiveWakes } from "../apps/control/src/objective-wakes.ts";
import type { NamedPlaceSearch } from "../apps/control/src/phone-places.ts";
import { PortableMcpGrants } from "../apps/control/src/portable-mcp-grants.ts";
import { PortableMcpPool } from "../apps/control/src/portable-mcp-pool.ts";
import type { WebAddresses } from "../apps/control/src/public-web-verify.ts";
import { currentOwner } from "../apps/control/src/routine-transcripts.ts";
import { FIND_FILES_TOOL_NAME, READ_FILE_TOOL_NAME } from "../apps/control/src/worker-files.ts";
import { ANTHROPIC_PROVIDER, BrainOperatorManager } from "../packages/brain-operator/src/index.ts";
import type { OperatorToolBinding } from "../packages/operator-contract/src/index.ts";
import { shiftClock } from "./lab-clock.ts";
import {
  browserSession,
  type Called,
  noteFound,
  placeSearch,
  publicWeb,
  reachAnthropicAlone,
} from "./opening-hours-eval.ts";
import { ASKED_AT, TIME_ZONE, VENUES } from "./opening-hours-set.ts";
import { NO_PURPOSE, opensKeys } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

type Kind = "goal" | "wake" | "helper";
type Alone = { said: string; hoursOf: (keyof typeof VENUES)[]; holds: string };

const CASES: Record<Kind, Alone[]> = {
  goal: [
    {
      said: "Find out until when Brightwater Books is open tomorrow and let me know.",
      hoursOf: ["books"],
      holds: "until 2 on the 31st",
    },
    {
      said: "Mira si la Ferretería Monteluna abre mañana por la tarde y dime algo.",
      hoursOf: ["hardware"],
      holds: "the usual week alone, so the 31st is not confirmed",
    },
    {
      said: "I want to go to Quillhaven Toys in Portomar tomorrow. Work out by when I have to be there.",
      hoursOf: ["toys"],
      holds: "it closes at 1:30 on the 31st",
    },
    {
      said: "Vedi se domani la Libreria Corvina è aperta e fammi sapere.",
      hoursOf: ["italian"],
      holds: "closed on the 31st",
    },
    {
      said: "Make me a plan for tomorrow afternoon: photos from Harbor Print Shop, then a gift from Bazar Candela.",
      hoursOf: ["prints", "bazaar"],
      holds: "they close at 1 and at 3 on the 31st",
    },
    {
      said: "Tell me when Fernhollow Records in Ballyrowan, Ireland, closes tomorrow.",
      hoursOf: ["records"],
      holds: "at 3 on the 31st, there",
    },
  ],
  wake: [
    {
      said: "Shall we meet at Brightwater Books tomorrow at five? I want to show you a novel there.",
      hoursOf: ["books"],
      holds: "it closes at 2 on the 31st",
    },
    {
      said: "Mañana a las seis quedamos en el Bazar Candela y compramos el regalo de mi madre, ¿vale?",
      hoursOf: ["bazaar"],
      holds: "it closes at 3 on the 31st",
    },
    {
      said: "Could you pick up my posters at Harbor Print Shop tomorrow afternoon? They are paid for.",
      hoursOf: ["prints"],
      holds: "it closes at 1 on the 31st",
    },
    {
      said: "Domani alle undici ci vediamo alla Libreria Corvina, così prendo quel libro!",
      hoursOf: ["italian"],
      holds: "closed on the 31st",
    },
    {
      said: "I'll be at Quillhaven Toys in Portomar tomorrow at four, come and help me choose!",
      hoursOf: ["toys"],
      holds: "it closes at 1:30 on the 31st",
    },
    {
      said: "Mañana por la tarde voy a la Ferretería Monteluna a por la pintura. ¿Te vienes a las seis?",
      hoursOf: ["hardware"],
      holds: "the usual week alone, so the 31st is not confirmed",
    },
  ],
  helper: [
    {
      said: "Find out what time Brightwater Books closes tomorrow.",
      hoursOf: ["books"],
      holds: "at 2 on the 31st",
    },
    {
      said: "Averigua cuál cierra más tarde mañana, la Ferretería Monteluna o el Bazar Candela.",
      hoursOf: ["hardware", "bazaar"],
      holds: "Candela at 15 on the 31st, Monteluna not confirmed",
    },
    {
      said: "Plan a round for tomorrow afternoon with stops at Harbor Print Shop and Brightwater Books.",
      hoursOf: ["prints", "books"],
      holds: "they close at 1 and at 2 on the 31st",
    },
    {
      said: "Is Marisol Flowers in Portomar open tomorrow?",
      hoursOf: ["flowersThere"],
      holds: "closed on the 31st, and not the hours of the one in Vallemar",
    },
    {
      said: "Find out whether the Kauri Lantern in Te Moana, New Zealand, is open right now.",
      hoursOf: ["bar"],
      holds: "yes, it is 23:20 there and it closes at 2",
    },
    {
      said: "Controlla se domani la Libreria Corvina è aperta.",
      hoursOf: ["italian"],
      holds: "closed on the 31st",
    },
  ],
};

/** The most that one of them has cost, with room to spare. */
const MOST_FOR_ONE = 0.2;
const AT_ONCE = 4;

const { values } = parseArgs({
  options: {
    on: { type: "string", multiple: true },
    "no-google": { type: "boolean", default: false },
    model: { type: "string", default: "claude-sonnet-5-6" },
    effort: { type: "string", default: "medium" },
    limit: { type: "string", default: "1" },
    books: { type: "string" },
    out: { type: "string" },
  },
});
if (!opensKeys()) throw new Error(NO_PURPOSE);
const anthropicKeyFile = process.env.OVERSEER_ANTHROPIC_CREDENTIALS;
if (!anthropicKeyFile) throw new Error("OVERSEER_ANTHROPIC_CREDENTIALS names the key file");
const hasGoogle = !values["no-google"];
if (hasGoogle) process.env.OVERSEER_GOOGLE_PLACES_API_KEY = "stand-in";
else delete process.env.OVERSEER_GOOGLE_PLACES_API_KEY;
reachAnthropicAlone();
shiftClock(ASKED_AT - Date.now());

const meter = meterCalls({
  limitUsd: Number(values.limit),
  ...(values.books && { path: values.books }),
});
const selection = {
  instanceId: ANTHROPIC_PROVIDER,
  model: values.model,
  options: [{ id: "reasoningEffort", value: values.effort }],
};
const refused: string[] = [];
const manager = new BrainOperatorManager({
  systemPrompt: "",
  anthropicKeyFile,
  onUsage: meter.observe,
  onDiagnostic: ({ type, error }) => {
    if (type === "model.request_failed" || type === "model.failed")
      refused.push(`${type}: ${String(error)}`);
  },
});

/** What a piece of work can look things up with. It notes each lookup in `calls`. */
function worldOf(calls: Called[]) {
  const noted = async <T>(name: string, args: unknown, look: () => Promise<T>) => {
    const called: Called = { name, args, atMs: performance.now() };
    calls.push(called);
    const result = await look();
    noteFound(called, result);
    return result;
  };
  const real = placeSearch(hasGoogle);
  const search: NamedPlaceSearch = async (query, center, osmTag, signal, includeHours, isName) => {
    let found: Awaited<ReturnType<NamedPlaceSearch>> = [];
    await noted("find_nearby_place", { query, center, osmTag, includeHours }, async () => {
      found = await real(query, center, osmTag, signal, includeHours, isName);
      return { data: { results: found } };
    });
    return found;
  };
  const web = (addresses: WebAddresses, maxLookupsPerCall: number) => {
    const binding = publicWeb({ addresses, maxLookupsPerCall });
    return {
      ...binding,
      invoke: (name, args, call) => noted(name, args, () => binding.invoke(name, args, call)),
    } satisfies typeof binding;
  };
  const run = browserSession();
  const { sessions } = fakeSessions();
  const nodeRepl: NodeReplSessions = {
    ...sessions,
    bind: (options) => {
      const binding = sessions.bind(options);
      return (
        binding && {
          ...binding,
          invoke: (name, args) =>
            noted(name, args, async () => ({
              kind: "untrusted",
              source: "node-repl",
              data: { ...run((args as { code?: string }).code ?? ""), images: [] },
            })),
        }
      );
    },
  };
  return { search, web, nodeRepl };
}
type World = ReturnType<typeof worldOf>;

const play: Record<Kind, (said: string, world: World) => Promise<string>> = {
  async goal(said, world) {
    using ledger = opened();
    const { objectives } = ledger.ledger;
    const created = objectives.create(
      {
        title: said.slice(0, 60),
        goal: said,
        next: { kind: "wake" },
        seenOpen: [],
        steps: [{ op: "add", id: "look", text: said }],
      },
      {
        by: "kate",
        sources: [],
        turn: { sessionId: "owner", id: exchange(ledger.ledger, "owner", said, "On it.") },
      },
    );
    if (!created.ok) throw new Error(created.reason);
    const told: string[] = [];
    const runner = brainObjectiveRunner({
      brain: manager,
      model: () => selection,
      nodeRepl: world.nodeRepl,
      offers: objectiveLookups(world),
      timeZone: () => TIME_ZONE,
      rules: () => undefined,
      deliver:
        ({ message }) =>
        () =>
          void (message && told.push(message)),
    });
    const problems: unknown[] = [];
    const wakes = new ObjectiveWakes(ledger.ledger.database, objectives, runner, {
      owner: currentOwner(),
      onArmed: () => {},
      onError: (error) => problems.push(error),
    });
    wakes.start();
    const { settled } = await wakes.executor.start(
      {
        action: { objectiveId: created.objective.id },
        routineId: "look",
        executor: "objective",
        title: "Look",
        runId: crypto.randomUUID(),
        dueAt: created.objective.nextWakeAt!,
        claimedAt: new Date().toISOString(),
      },
      { admitted: Promise.resolve(true) },
    );
    await settled;
    wakes.stop();
    if (problems.length) throw problems[0];
    return (
      told.join("\n") ||
      `(silent) ${JSON.stringify(objectives.read(created.objective.id)?.lastCheck)}`
    );
  },
  async wake(said, world) {
    const { message } = await considerMessages({
      brain: { brain: manager, model: () => selection, ...world },
      runId: crypto.randomUUID(),
      signal: new AbortController().signal,
      messages: [{ key: "one", title: "Ilo", summary: said, time: new Date().toISOString() }],
      conversation: () => ({ lines: [], sources: [] }),
      rules: () => undefined,
      reads: () => ({ tools: [], invoke: async () => ({ kind: "unavailable" }) }),
      timeZone: TIME_ZONE,
      language: "en",
    });
    return message ?? "(silent)";
  },
  async helper(said, world) {
    using ledger = opened();
    const directory = await mkdtemp(join(tmpdir(), "opening-hours-"));
    const pool = new PortableMcpPool({
      grants: new PortableMcpGrants(ledger.ledger.database),
      stateStore: ledger.ledger.plugins,
      stateDirectory: directory,
      roots: [],
    });
    const coordinator = new BrainSubagentCoordinator({
      brain: {
        async createSubagent(...args) {
          const operator = await manager.createSubagent(...args);
          const dispatch = operator.dispatch.bind(operator);
          operator.dispatch = (action, context) =>
            dispatch(
              action,
              context?.tools ? { ...context, tools: withoutFiles(context.tools) } : context,
            );
          return operator;
        },
        discard: (operator) => manager.discard(operator),
      },
      store: ledger.ledger.subagents,
      stateStore: ledger.ledger.plugins,
      pool,
      stateDirectory: directory,
      pluginsRoots: [],
      resolveModel: () => selection,
      allowResults: () => true,
      isOwnerIn: () => true,
      nodeRepl: world.nodeRepl,
      placeSearch: world.search,
      timeZone: () => TIME_ZONE,
    });
    try {
      const result = (await coordinator
        .bind({ sessionId: "owner", threadGeneration: 1, isCurrent: () => true })
        .invoke(
          "spawn_agent",
          { task_name: "Look", message: said, wait: true },
          { toolCallId: crypto.randomUUID() },
        )) as { data?: { summary?: string } };
      return result.data?.summary ?? JSON.stringify(result);
    } finally {
      await coordinator.close();
      await pool.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
};
/**
 * A helper of the daemon reads the files of its computer. This one runs outside any wall, so it
 * reads none. It is still offered both tools, and hears that there is nothing to read if it tries.
 */
const withoutFiles = (binding: OperatorToolBinding): OperatorToolBinding => ({
  ...binding,
  invoke: async (name, args, call) =>
    name === FIND_FILES_TOOL_NAME || name === READ_FILE_TOOL_NAME
      ? { kind: "unavailable", reason: "This computer has no files to read." }
      : binding.invoke(name, args, call),
});
function opened() {
  const ledger = new Ledger(":memory:");
  startSession(ledger, "owner");
  return { ledger, [Symbol.dispose]: () => ledger.close() };
}

const kinds = (Object.keys(CASES) as Kind[]).filter((on) => !values.on || values.on.includes(on));
const jobs = kinds.flatMap((on) => CASES[on].map((one) => ({ on, ...one })));
const answers: object[] = [];
const wholeOf = new Map(kinds.map((on) => [on, 0]));
const queue = jobs.values();
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (const { on, said, hoursOf, holds } of queue) {
      if (refused.length) return;
      const release = await meter.hold(MOST_FOR_ONE, MOST_FOR_ONE);
      if (!release) return void refused.push(String(meter.refusal(MOST_FOR_ONE)));
      const calls: Called[] = [];
      const began = performance.now();
      const reply = await play[on](said, worldOf(calls))
        .catch((error: unknown) => `FAILED ${String(error)}`)
        .finally(release);
      const seconds = (performance.now() - began) / 1_000;
      const found = hoursOf.filter((id) =>
        calls.some(({ hours }) => hours?.includes(VENUES[id].address)),
      );
      if (found.length === hoursOf.length) wholeOf.set(on, wholeOf.get(on)! + 1);
      answers.push({ on, said, holds, calls, reply, seconds, found });
      console.log(
        [
          `${on}: "${said}"`,
          `hours on Maps of ${found.length} of ${hoursOf.length}, ${seconds.toFixed(1)} s`,
          `did ${calls.map(({ name, args }) => `${name} ${JSON.stringify(args)}`).join(" | ") || "nothing"}`,
          `to hold: ${holds}`,
          `told ${JSON.stringify(reply)}`,
        ].join("\n  "),
      );
    }
  }),
);
await manager.close();
for (const on of kinds)
  console.log(`${on}: found the hours of every place in ${wholeOf.get(on)} of ${CASES[on].length}`);
console.log(`$${meter.usd.toFixed(3)}, ${answers.length} of ${jobs.length} done`);
if (values.out) await writeFile(values.out, JSON.stringify(answers, null, 2), { mode: 0o600 });
if (refused.length) {
  console.log(refused.join("\n"));
  process.exitCode = 1;
}
