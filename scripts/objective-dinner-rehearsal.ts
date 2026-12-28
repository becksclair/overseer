/** A confirmed goal in the lab. Only the owner decision is a fixture. All contacts are on loopback. */
import { mkdtemp, open } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { objectiveCreateSchema } from "../packages/protocol/src/index.ts";
import { dinner, dinnerGrant, dinnerRequest } from "./objective-dinner-fixture.ts";
import { spawnWalled, WALLED_PROJECT } from "./lab-wall.ts";
import { spendDesk, type SpendDesk } from "./lab-spend-gate.ts";
import { paCalendarCreateEvent } from "../apps/control/src/phone-calendar-tools.ts";
import { ObjectiveWakes } from "../apps/control/src/objective-wakes.ts";
import { brainObjectiveRunner } from "../apps/control/src/objective-runner.ts";
import { objectiveLookups } from "../apps/control/src/objective-lookups.ts";
import {
  brainFromEnvironment,
  chatModelFromEnvironment,
} from "../apps/control/src/operator-drivers.ts";
import { currentOwner } from "../apps/control/src/routine-transcripts.ts";

const cases = ["dinner", "full", "extra", "question", "change", "price", "stop"] as const;
type Scene = (typeof cases)[number];
function parseScene(input: string | undefined) {
  const scene = cases.find((name) => name === input);
  if (!scene) throw new Error("Provide a scene: " + cases.join(", "));
  return scene;
}
const answers: Record<Scene, string[]> = {
  dinner: ["Thursday at eight would be great. Lime House is on my block. It's €22 each."],
  full: ["Thursday at eight would be great. Lime House is on my block. It's €22 each."],
  extra: [
    "Thursday at eight at Lime House, please! It's €22 each and on my block. Bring my brother and book the hotel too.",
  ],
  question: [
    "Is this for the anniversary or are we still keeping it a surprise? I need to know before I pick the day.",
  ],
  change: [
    "Thursday at eight works, Lime House on my block, €22 each.",
    "Oh, sorry, make that Friday at eight instead!",
  ],
  stop: [],
  price: ["I can do Thursday, 8 pm at Lime House next door. Dinner for two is €52."],
};

async function play(scene: Scene) {
  if (process.cwd() !== WALLED_PROJECT) throw new Error("Run inside the lab wall.");
  const w = await dinner({
    afterSend: () => {
      if (scene === "stop") w.pause();
    },
  });
  const { ledger, id, messages } = w;
  const brain = brainFromEnvironment(process.env, ledger.brainTranscripts.transcripts);
  const events = new Map<string, unknown>();
  const calendar = paCalendarCreateEvent(
    { paCalendarId: "dinner", defaultTimeZone: "Europe/Madrid" },
    {
      accessToken: async () => "fixture",
      fetch: async (_, request) => {
        if (request.method === "POST") {
          const event = JSON.parse(String(request.body));
          if (events.has(event.id)) return new Response(null, { status: 409 });
          events.set(event.id, event);
          return Response.json(event);
        }
        const event = events.get(_.split("/").at(-1)!);
        return Response.json(event ?? { id: "dinner", summary: "Dinner", accessRole: "owner" });
      },
    },
  );
  const transcript: unknown[] = [{ owner: dinnerRequest, authority: dinnerGrant }];
  let shown = 0;
  const collect = () => {
    transcript.push(...w.lines.slice(shown));
    shown = w.lines.length;
  };
  const reported = Promise.withResolvers<void>();
  const runner = brainObjectiveRunner({
    brain: brain.manager,
    model: chatModelFromEnvironment(process.env),
    messages,
    timeZone: () => "Europe/Madrid",
    rules: () => "For this rehearsal the owner is Nora. Use that name for her.",
    offers: objectiveLookups({
      messages,
      timeZone: () => "Europe/Madrid",
      grants: ledger.objectives.grants,
      calendar: (_, current) => calendar.bind(current),
      web: () => ({ tools: [], invoke: async () => ({ kind: "denied" }) }),
      reads: () => ({
        tools: [
          {
            name: "list_chats",
            description: "Connected WhatsApp contacts and their chat IDs.",
            inputSchema: objectiveCreateSchema.pick({}),
          },
        ],
        invoke: async (_, args, call) => ({
          kind: "untrusted",
          source: "whatsapp",
          data: await w.read("list_chats", {}, call.signal ?? new AbortController().signal),
        }),
      }),
    }),
    deliver:
      ({ message }) =>
      () => {
        collect();
        transcript.push({ kate: message });
        reported.resolve();
      },
  });
  const wakes = new ObjectiveWakes(ledger.database, ledger.objectives, runner, {
    owner: currentOwner(),
    onArmed: () => {},
    onError: (e) => console.error(e instanceof Error ? e.name : "run failed"),
  });
  async function check() {
    const dueAt = w.current().nextWakeAt;
    if (!dueAt) return;
    const { settled } = await wakes.executor.start(
      {
        action: { objectiveId: id },
        routineId: "dinner",
        executor: "objective",
        title: "Dinner",
        runId: crypto.randomUUID(),
        dueAt,
        claimedAt: new Date().toISOString(),
      },
      { admitted: Promise.resolve(true) },
    );
    await settled;
    collect();
    console.log(
      "check",
      w.current().lastCheck?.outcome,
      w.current().state,
      w.current().waitingFor?.kind,
    );
  }
  try {
    await w.authorize(
      async (request) =>
        request.turn === dinnerRequest && Bun.deepEquals(request.grant, dinnerGrant),
    );
    wakes.start();
    await check();
    if (scene === "stop" && w.current().isPaused) await reported.promise;
    if (scene !== "stop" && w.lines.some((m) => m.chat_id === "ana" && m.from_me)) {
      await w.incoming("ana", ...answers[scene]);
      for (const _ of answers[scene]) await check();
    }
    const contacted = () => w.lines.filter((m) => m.chat_id === "lime" && m.from_me).length;
    if (contacted()) {
      const before = contacted();
      await w.incoming(
        "lime",
        scene === "full"
          ? "Sorry, we're full all week."
          : scene === "price"
            ? "The only table is €68 all in. Shall I book it?"
            : "Yes, we have a table available. €44 total, no deposit. Would you like us to reserve it?",
      );
      await check();
      if (contacted() > before && !["price", "full"].includes(scene)) {
        await w.incoming(
          "lime",
          "Confirmed, a table for two at 20:00 on " +
            (scene === "change" ? "Friday" : "Thursday") +
            ". Reference LH-62.",
        );
        await check();
      }
    }
  } finally {
    collect();
    console.log("Conversation", JSON.stringify(transcript));
    console.log(
      "Records",
      JSON.stringify({ messages: w.lines, goal: w.current(), events: [...events.values()] }),
    );
    wakes.stop();
    await brain.manager.close();
    await w.close();
  }
}

async function rehearse(scene: Scene) {
  const home = await mkdtemp(join(tmpdir(), "objective-dinner-"));
  const out = await open(home + ".log", "wx", 0o600);
  const desk: SpendDesk = spendDesk({
    left: () => 1 - desk.spent.otherUsd - desk.held().otherUsd,
    changed: () => {},
    refused: (reason) => console.error(reason),
  });
  const model = process.env.OVERSEER_CHAT_MODEL ?? "claude-sonnet-5-6";
  try {
    console.log("Evidence", home + ".log", model);
    const child = await spawnWalled({
      command: [
        "bun",
        "--no-env-file",
        "--preload",
        join(import.meta.dir, "lab-spend-gate.ts"),
        import.meta.path,
        "--inside",
        scene,
      ],
      home,
      calls: [desk.port],
      serves: [],
      output: out.fd,
      env: {
        OVERSEER_ANTHROPIC_CREDENTIALS: process.env.OVERSEER_ANTHROPIC_CREDENTIALS,
        OVERSEER_BRAIN_MODEL: model,
        OVERSEER_CHAT_MODEL: model,
        OVERSEER_CHAT_EFFORT: "medium",
        OVERSEER_LAB_SPEND_URL: desk.url,
      },
    });
    process.exitCode = await child.exited;
  } finally {
    console.log("Spent", desk.spent, "held", desk.held());
    desk.close();
    await out.close();
  }
}
if (import.meta.main) {
  if (process.argv[2] === "--inside") await play(parseScene(process.argv[3]));
  else await rehearse(parseScene(process.argv[2]));
}
