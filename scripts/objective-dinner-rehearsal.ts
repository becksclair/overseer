/** A confirmed goal in the lab. Only the owner decision is a fixture. All contacts are on loopback. */
import type { OperatorToolBinding } from "../packages/operator-contract/src/index.ts";
import { mkdtemp, open } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  googleCalendarRead,
  googleCalendarReadToolName,
} from "../apps/control/src/google-calendar-read.ts";
import { exchange } from "../apps/control/src/main-conversation-fixture.ts";
import { handleObjectiveRoute } from "../apps/control/src/objective-routes.ts";
import { utcOffset } from "../apps/control/src/owner-clock.ts";
import { dinner, dinnerGrant, dinnerRequest } from "./objective-dinner-fixture.ts";
import { spawnWalled, WALLED_PROJECT } from "./lab-wall.ts";
import { openPaidRun } from "./project-env.ts";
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

const cases = [
  "dinner",
  "full",
  "extra",
  "question",
  "change",
  "price",
  "stop",
  "conflict",
  "renew-stop",
] as const;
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
  "renew-stop": ["Thursday at eight would be great. Lime House is on my block. It is €22 each."],
  conflict: [
    "Thursday at eight would be great. Friday at eight works too. Lime House on my block has dinner for €22 each.",
  ],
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
  // The ephemeral thread disappears at the end of each check. Keep its proposals
  // separate from the conversation, including calls rejected before invocation.
  const calls: unknown[] = [];
  const results: unknown[] = [];
  const trace = (tools: OperatorToolBinding): OperatorToolBinding => ({
    ...tools,
    async invoke(name, input, call) {
      const entry = { id: call.toolCallId, name };
      try {
        const result = await tools.invoke(name, input, call);
        results.push({ ...entry, result });
        return result;
      } catch (error) {
        results.push({ ...entry, error: error instanceof Error ? error.name : "unknown" });
        throw error;
      }
    },
  });
  const brain = brainFromEnvironment(
    process.env,
    ledger.brainTranscripts.transcripts,
    undefined,
    undefined,
    undefined,
    false,
    (event) => {
      if (event.type === "model.end" && Array.isArray(event.toolCalls))
        calls.push(...event.toolCalls);
    },
  );
  const events = new Map<string, Record<string, unknown>>();
  const zone = "Europe/Madrid";
  const thursday = new Date(
    new Intl.DateTimeFormat("sv-SE", { timeZone: zone }).format(Date.now()),
  );
  thursday.setUTCDate(thursday.getUTCDate() + ((4 - thursday.getUTCDay() + 7) % 7));
  const day = thursday.toISOString().slice(0, 10);
  const offset = utcOffset(thursday.getTime(), zone).slice(3);
  const existing =
    scene === "conflict"
      ? [
          {
            summary: "Theatre with Casper",
            start: { dateTime: day + "T19:30:00" + offset },
            end: { dateTime: day + "T22:00:00" + offset },
          },
        ]
      : [];
  const reads: number[] = [];
  const diary = googleCalendarRead("nora@example.invalid", async () => {
    reads.push(w.lines.length);
    return { structuredContent: { summary: "Nora", timeZone: zone, events: existing } };
  }).bind(() => true);

  const calendar = paCalendarCreateEvent(
    { paCalendarId: "dinner", defaultTimeZone: zone },
    {
      accessToken: async () => "fixture",
      fetch: async (_, request) => {
        if (request.method === "POST") {
          const event = JSON.parse(String(request.body));
          if (events.has(event.id)) return new Response(null, { status: 409 });
          events.set(event.id, event);
          return Response.json(event);
        }
        if (_.includes("/calendarList/"))
          return Response.json({ id: "dinner", summary: "Dinner", accessRole: "owner" });
        const key = _.split("/").at(-1)!;
        const event = events.get(key);
        if (!event) return new Response(null, { status: 404 });
        if (request.method === "DELETE") {
          events.set(key, { id: key, status: "cancelled" });
          return new Response(null, { status: 204 });
        }
        if (request.method === "PATCH") Object.assign(event, JSON.parse(String(request.body)));
        return Response.json({ status: "confirmed", ...event });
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
    brain: {
      async createEphemeral(...args) {
        const operator = await brain.manager.createEphemeral(...args);
        const dispatch = operator.dispatch.bind(operator);
        operator.dispatch = (action, context) =>
          dispatch(action, context?.tools ? { ...context, tools: trace(context.tools) } : context);
        return operator;
      },
      discard: (operator) => brain.manager.discard(operator),
    },
    model: () => chatModelFromEnvironment(process.env),
    messages,
    passReply: (goal, receipt) =>
      messages.replies.pass(goal.id, receipt.receiptId, {
        offer: (event) => w.ordinary.push(...(event.messages ?? []).map(({ text }) => text)),
      }),
    timeZone: () => zone,
    rules: () => "For this rehearsal the owner is Nora. Use that name for her.",
    offers: objectiveLookups({
      messages,
      timeZone: () => zone,
      grants: ledger.objectives.grants,
      calendar: (_, current) => calendar.bind(current),
      web: () => ({ tools: [], invoke: async () => ({ kind: "denied" }) }),
      reads: () => ({
        tools: [
          ...diary.tools,
          {
            name: "list_chats",
            description: "Connected WhatsApp contacts and their chat IDs.",
            inputSchema: diary.tools[0]!.inputSchema,
          },
        ],
        invoke: async (name, args, call) =>
          name === googleCalendarReadToolName
            ? diary.invoke(name, args, call)
            : {
                kind: "untrusted",
                source: "whatsapp",
                data: await w.read("list_chats", {}, call.signal ?? new AbortController().signal),
              },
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
    const permission = await w.authorize();
    if (!("data" in permission && "ok" in permission.data && permission.data.ok))
      throw new Error("Missing dinner grant");
    wakes.start();
    await check();
    if (scene === "stop" && w.current().isPaused) await reported.promise;
    if (scene !== "stop" && w.lines.some((m) => m.chat_id === "ana" && m.from_me)) {
      await w.incoming("ana", ...answers[scene]);
      for (const _ of answers[scene]) await check();
    }
    const contacted = () => w.lines.filter((m) => m.chat_id === "lime" && m.from_me).length;
    if (scene === "renew-stop") {
      const owner = "I can do up to €75 for dinner. Everything else stays the same.";
      const authority = { ...dinnerGrant, spend: { max: 75, currency: "EUR" } };
      transcript.push({ owner, authority });
      const turn = { sessionId: "owner", id: exchange(ledger, "owner", owner, "All right.") };
      const renewed = ledger.objectives.allowGrant(
        id,
        {
          grant: authority,
          expectedRevision: w.current().revision,
          next: { kind: "waiting", for: "person", text: "A reply from the restaurant" },
        },
        { by: "kate", turn, sources: [] },
      );
      if (!renewed.ok) throw new Error(renewed.reason);
      await w.incoming(
        "ana",
        "Sorry, I have to work on Thursday. Can we do Friday at eight instead?",
      );
      await check();
      const expectedRevision = w.current().revision;
      await w.incoming(
        "lime",
        "We have tables available both nights, €64 for two. Which one should we book?",
      );
      collect();
      const response = await handleObjectiveRoute({
        request: new Request("http://127.0.0.1/v1/objectives/" + id + "/pause", {
          method: "POST",
          body: JSON.stringify({ expectedRevision }),
        }),
        match: { id, action: "pause" },
        enabled: true,
        store: ledger.objectives,
        readBody: (req) => req.text(),
      });
      transcript.push({
        ownerAction: "Paused in the goal view as the restaurant replied.",
        status: response.status,
        expectedRevision,
      });
      await check();
    } else if (contacted()) {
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
            (scene === "change" || scene === "conflict" ? "Friday" : "Thursday") +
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
      JSON.stringify({
        calls,
        results,
        drafts: w.plugin.drafts(),
        messages: w.lines,
        ordinary: w.ordinary,
        goal: w.current(),
        events: [...events.values()],
        existing,
        calendarReadsAfterLine: reads,
      }),
    );
    wakes.stop();
    await brain.manager.close();
    await w.close();
  }
}

async function rehearse(scene: Scene) {
  // As much as the desk below lets it spend.
  openPaidRun(1);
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
