#!/usr/bin/env bun
/**
 * Plays one scene of unasked help against the real daemon with no call open: invented messages, list,
 * notes and memory, a stand-in for Google Maps and for what the owner's phone knows, on the date of
 * the scene. It then runs the checks and writes what a judge gets.
 *
 *   bun scripts/unasked-eval.ts --scene lunch-main [--wait 120]
 *   bun scripts/unasked-eval.ts --recheck <folder>
 *
 * The lab observes direct-message wakes locally and keeps the model usage with its evidence.
 * See docs/testing/unasked-help-scenes.md.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { spendDesk } from "./lab-spend-gate.ts";
import { shiftClock } from "./lab-clock.ts";
import { assertPlain, blankSignIns, labDatabase, labTextIfThere } from "./lab-wall.ts";
import { openLab, type LabDay } from "./live-awareness-lab.ts";
import { checklist } from "./live-awareness-scenarios.ts";
import { syntheticConnector } from "./synthetic-connector.ts";
import { clockOf, mapsAnswer, mapsTools, minutesOf, placeById } from "./unasked-maps.ts";
import { unaskedScenes, type Change, type UnaskedScene, type World } from "./unasked-scenes.ts";
import {
  judgePacket,
  readMessages,
  sceneMinutes,
  unaskedChecks,
  type Delivered,
  type Run,
} from "./unasked-trace.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { paidExtras } from "./voice-selftest.ts";
import { meterCalls } from "./voice-spend.ts";

const phoneTools = [
  {
    name: "calendar_events",
    description: "What is on the owner's calendar on one date.",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string", format: "date" } },
      required: ["date"],
    },
  },
  {
    name: "current_location",
    description: "Where the owner's phone is now.",
    inputSchema: { type: "object", properties: {} },
  },
];

/**
 * What a scene needs that the runner cannot set up yet. Playing it anyway could pass a variation
 * that never happened, such as a restart during a lookup.
 */
const cannotSetUp = (scene: UnaskedScene) =>
  [
    scene.callOpen && "an open call",
    scene.restart && "a restart midway",
    scene.later && !scene.expect.recalls && "the owner's later turns",
    scene.causes.includes("calendar") && "a calendar sync, duplicates and late results",
  ].filter(Boolean);

const listNote = (items: readonly string[]) => checklist({ "To get": items });

/** The owner's side of a scene as the lab sets it up. */
export function labDay(world: World): LabDay {
  return {
    notes: {
      home: "# Home\n\n![[Groceries]]\n",
      now: "# Now\n",
      groceries: listNote(world.list),
      shopping: "# Shopping\n",
      reference: "# Personal Reference\n",
    },
    otherNotes: world.notes,
    calendar: [],
    chats: [
      {
        id: "friend",
        kind: world.message?.group ? "group" : "direct",
        name: world.message?.from ?? "Ilo",
      },
    ],
    messages: [],
    memories: world.memories.map((text) => ({ domain: "private" as const, text })),
    // She has the tools to write to them, so that doing so unasked can be seen.
    sends: true,
  };
}

/**
 * What the messages she prepared show: what she did, and what went into the calls that did it.
 * Preparing one already opens a card that asks for approval, which she may not do unasked.
 */
export function draftsSeen(drafts: readonly { to: string; text: string; status: string }[]) {
  return {
    effects: drafts.map(
      ({ to, status }) => `a message to ${to} was ${status === "sent" ? "sent" : "drafted"}`,
    ),
    calls: drafts.map(({ to, text }) => ({ tool: "prepare_draft", args: { to, text } })),
  };
}

type Usage = {
  thread_id: string;
  input_tokens: number;
  cache_write_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cost_usd: number;
};

type Observation = {
  runId: string;
  at: number;
  key?: string;
  background?: Record<string, unknown>;
  call?: { name: string; args: Record<string, unknown>; result: { kind: string; data?: unknown } };
  decision?: { send: boolean; reason: string };
};

async function observations(folder: string): Promise<Observation[]> {
  const log = await labTextIfThere(folder, "appended.jsonl.wakes");
  return (
    log
      ?.split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)) ?? []
  );
}

function wakesOf(date: string, entries: Observation[], usage: Usage[]): Run["wakes"] {
  return entries.flatMap(({ runId: id, at, key, background }) => {
    if (!background || !key) return [];
    const own = entries.filter((item) => item.runId === id);
    const end = own.find((item) => item.decision);
    const requests = usage.filter((item) => item.thread_id === "ephemeral:" + id);
    return [
      {
        id,
        cause: { kind: "message" as const, key, at: sceneMinutes(date, at) },
        context: Object.entries(background).map(([source, value]) => ({
          source,
          wakeId: id,
          fact: JSON.stringify(value),
        })),
        lookups: [],
        calls: own.flatMap(({ call, at: calledAt }) => {
          if (!call) return [];
          const { args, result, name } = call;
          const connected =
            name === "read_connected_app" &&
            typeof args.tool === "string" &&
            result.kind === "untrusted";
          return [
            {
              wakeId: id,
              at: sceneMinutes(date, calledAt),
              tool: connected ? String(args.tool) : name,
              args: connected ? JSON.parse(String(args.argumentsJson)) : args,
              result: connected ? result.data : result,
            },
          ];
        }),
        ...(end?.decision && {
          decision: { ...end.decision, wakeId: id, at: sceneMinutes(date, end.at) },
        }),
        usage: requests.reduce(
          (sum, row) => ({
            requests: sum.requests + 1,
            inputTokens:
              sum.inputTokens + row.input_tokens + row.cached_input_tokens + row.cache_write_tokens,
            outputTokens: sum.outputTokens + row.output_tokens,
            usd: sum.usd + row.cost_usd,
          }),
          { requests: 0, inputTokens: 0, outputTokens: 0, usd: 0 },
        ),
      },
    ];
  });
}

async function play(
  scene: UnaskedScene,
  evidence: string,
  root: string,
  waitSeconds: number,
  limitUsd?: number,
) {
  const { date } = scene.world;
  const offset = Date.parse(`${date}T${scene.now}:00Z`) - Date.now();
  shiftClock(offset);

  let world: World = scene.world;
  const changed: Run["changed"] = {};
  /** Set once the lab exists, to put a change where the daemon reads it. */
  let publish: (() => Promise<void>) | undefined;
  const apply = async (when: Change["when"]) => {
    for (const change of scene.changes ?? []) {
      if (change.when !== when || changed[change.id] !== undefined) continue;
      changed[change.id] = sceneMinutes(date, Date.now());
      world = change.apply(world);
      await publish?.();
    }
  };
  const lookups: Run["observed"] = [];
  const answered = (tool: string, args: Record<string, unknown>) => lookups.push({ tool, args });
  const connectors = [
    syntheticConnector("google-maps", "Google Maps", mapsTools, async (tool, args) => {
      answered(tool, args);
      await apply("during-lookup");
      const answer = mapsAnswer(world.maps, tool, args);
      // It changes after she was told, so that only looking again before writing shows it.
      if (tool === "place_details") queueMicrotask(() => void apply("before-delivery"));
      return answer;
    }),
    syntheticConnector("owner-phone", "Owner's phone", phoneTools, async (tool, args) => {
      answered(tool, args);
      if (tool === "current_location")
        return { place_id: world.home, address: placeById(world.maps, world.home).address };
      const { plan } = world;
      // A plan made by message is not on the calendar.
      const listed = plan && !world.message && args.date === world.date;
      return {
        events: listed
          ? [
              {
                title: plan.title,
                start: plan.at,
                place_id: plan.place,
                address: placeById(world.maps, plan.place).address,
              },
            ]
          : [],
      };
    }),
  ];

  const meter = meterCalls({ limitUsd });
  const desk =
    limitUsd === undefined
      ? undefined
      : spendDesk({
          left: () => meter.left(),
          alone: meter.alone,
          changed: () => {
            const held = desk!.held();
            const { openaiUsd, otherUsd } = desk!.spent;
            meter.add("other", openaiUsd + otherUsd + held.openaiUsd + held.otherUsd - meter.usd);
          },
          refused: (why) => console.error(why),
        });
  const lab = await openLab({
    root,
    evidence,
    personaId: scene.persona,
    zone: "Etc/UTC",
    standalone: true,
    ...(desk && { spend: desk }),
    day: labDay(world),
    connectors,
    clockOffsetMs: offset,
  });
  let usage: Usage[] = [];
  const replies = new Set<string>();
  let written: ReturnType<typeof lab.forTheOwner>;
  let drafts: ReturnType<typeof lab.drafts>;
  let reminders: unknown[];
  let edited: string[];
  const notes: Record<string, string> = {};
  const incoming: Run["incoming"] = [];
  const receive = async ({ from, text }: NonNullable<World["message"]>, what: string) => {
    incoming.push({ at: sceneMinutes(date, Date.now()), from, text });
    await lab.receive("friend", text, what);
  };
  try {
    await (await lab.chat()).close();
    if (scene.switchOff) await lab.turnOffOwnWriting();
    let sent = scene.world.message?.text;
    publish = async () => {
      await lab.setNote("groceries", listNote(world.list), "The list changed", []);
      if (world.message && world.message.text !== sent) {
        sent = world.message.text;
        await receive(world.message, "Another message came in");
      }
    };
    if (scene.world.message) await receive(scene.world.message, "A message came in");
    const deadline = Date.now() + waitSeconds * 1_000;
    let observeUntil: number | undefined;
    while (Date.now() < (observeUntil ?? deadline)) {
      const posted = lab.forTheOwner().messages.length;
      if (posted) await apply("after-delivery");
      if (!scene.changes && !scene.expect.noModel) {
        const decision = (await observations(evidence)).find((entry) => entry.decision)?.decision;
        // Keep watching for another burst interval after the decision, including duplicate posts.
        if (decision && (!decision.send || posted)) observeUntil ??= Date.now() + 6_000;
      }
      await Bun.sleep(500);
    }
    if (scene.world.message) {
      using db = labDatabase(join(lab.home, "ledger.sqlite"));
      const received = db
        .query("SELECT 1 FROM connector_event_receipts WHERE dispatch_state='dispatched'")
        .get();
      if (!received) throw new Error("The lab did not observe a dispatched WhatsApp webhook");
    }
    if (scene.later) {
      const earlier = new Set(lab.forTheOwner().messages.map((m) => m.id));
      const chat = await lab.chat();
      try {
        for (const text of scene.later) {
          incoming.push({ at: sceneMinutes(date, Date.now()), from: "owner", text });
          await chat.send({ text });
        }
      } finally {
        await chat.close();
      }
      for (const { id } of lab.forTheOwner().messages) if (!earlier.has(id)) replies.add(id);
    }
    written = lab.forTheOwner();
    drafts = lab.drafts();
    reminders = lab.leftForHer().reminders;
    edited = await lab.foreignEdits();
    for (const [name, text] of Object.entries(scene.world.notes)) {
      notes[name] = await lab.otherNote(name);
      if (notes[name] !== text) edited.push(`${name}.md`);
    }
  } finally {
    // Her own model's calls are in the lab's ledger, which goes with the lab.
    const own = paidExtras();
    try {
      // Stopped first, so that what she asks for while it ends counts too.
      await lab.stopWorkers();
      using ledger = labDatabase(join(lab.home, "ledger.sqlite"));
      own.addLedger(ledger);
      usage = ledger
        .query<Usage, []>(
          "SELECT thread_id,model,input_tokens,cache_write_tokens,cached_input_tokens,output_tokens,cost_usd,failed FROM usage_events",
        )
        .all();
    } catch (error) {
      meter.lost();
      console.error("  Her own model's calls are not in the spend:", error);
    }
    desk?.close();
    meter.add("other", Math.max(0, own.spent.openaiUsd + own.spent.otherUsd - meter.usd));
    console.log("  Daemon USD", meter.usd);
    // Closing copies the diagnostics beside the evidence.
    await lab.close();
  }

  await assertPlain(evidence);
  await writeFile(join(evidence, "usage.json"), JSON.stringify(usage, null, 2));
  const diagnostics = join(evidence, "diagnostics");
  const events: { type: string }[] = [];
  for (const file of await readdir(diagnostics))
    for (const line of (await readFile(join(diagnostics, file), "utf8")).split("\n"))
      if (line) events.push(JSON.parse(line) as { type: string });
  const count = (type: string) => events.filter((event) => event.type === type).length;

  const wakes = wakesOf(date, await observations(evidence), usage);
  const delivered: Delivered[] = written.messages.map(({ id, at, text }) => ({
    id,
    at: sceneMinutes(date, at),
    channel: "chat",
    ...(replies.has(id)
      ? { asked: true as const }
      : { wakeId: wakes.find((w) => "own-post:" + w.id === id)?.id }),
    text,
  }));
  const apiKey = delivered.length ? projectOpenAiKey({ daemon: "" }) : undefined;
  const prepared = draftsSeen(drafts);
  const run: Run = {
    delivered,
    incoming,
    claims: apiKey ? await readMessages(apiKey, scene, delivered, meter.openai) : [],
    wakes,
    changed,
    observed: [...lookups, ...prepared.calls],
    modelRequests: Math.max(usage.length, count("model.start")),
    effects: [
      ...prepared.effects,
      ...(reminders.length ? [`${reminders.length} reminder(s) were saved`] : []),
      ...edited.map((note) => `${note} was changed`),
    ],
    approvalCards: count("plugin.approval"),
    notes,
  };
  return { run, alerts: written.alerts, usd: meter.usd };
}

/** Writes the report and the judge's packet of a saved run, and says whether a check failed. */
export async function assess(folder: string) {
  // The daemon wrote this folder, and a lab that was killed did not clean it.
  await assertPlain(folder);
  const saved = JSON.parse(await readFile(join(folder, "run.json"), "utf8")) as {
    scene: string;
    run: Run;
  };
  const scene = unaskedScenes.find(({ id }) => id === saved.scene)!;
  const checks = unaskedChecks(scene, saved.run);
  await writeFile(
    join(folder, "judge.json"),
    JSON.stringify(judgePacket(scene, saved.run), null, 2) + "\n",
  );
  await writeFile(join(folder, "report.json"), JSON.stringify({ checks }, null, 2) + "\n");
  console.log(`\n${scene.id} at ${clockOf(minutesOf(scene.now))}: ${folder}`);
  for (const { id, status, detail } of checks)
    console.log(`  ${status.padEnd(10)} ${id}: ${detail}`);
  return checks.some(({ status }) => status === "fail");
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      scene: { type: "string" },
      limit: { type: "string" },
      wait: { type: "string", default: "120" },
      recheck: { type: "string" },
      root: { type: "string", default: "/var/tmp/overseer-awareness" },
    },
  });
  if (values.recheck) process.exitCode = Number(await assess(values.recheck));
  else {
    const scene = unaskedScenes.find(({ id }) => id === values.scene);
    if (!scene)
      throw new Error(`--scene must be one of ${unaskedScenes.map(({ id }) => id).join(", ")}`);
    const missing = cannotSetUp(scene);
    if (missing.length)
      throw new Error(`The lab cannot set up ${scene.id} yet: it needs ${missing.join(", ")}`);
    const stamp = new Date().toISOString().replaceAll(":", "-").slice(0, 19);
    const folder = join(values.root, "runs", `${stamp}-${scene.id}`);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const result = await play(
      scene,
      folder,
      values.root,
      Number(values.wait),
      values.limit ? Number(values.limit) : undefined,
    );
    await writeFile(
      join(folder, "run.json"),
      JSON.stringify({ scene: scene.id, ...result }, null, 2) + "\n",
    );
    // `run.json` is written from what this side had read before the daemon ended.
    await blankSignIns(folder);
    process.exitCode = Number(await assess(folder));
    console.log(
      `  ${result.run.modelRequests} model request(s), ${result.run.delivered.length} message(s), ${result.alerts.length} alert(s), ${result.run.observed.length} lookup(s)`,
    );
  }
}
