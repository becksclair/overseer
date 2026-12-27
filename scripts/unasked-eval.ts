#!/usr/bin/env bun
/**
 * Plays one scene of unasked help against the real daemon with no call open: invented messages, list,
 * notes and memory, a stand-in for Google Maps and for what the owner's phone knows, on the date of
 * the scene. It then runs the checks and writes what a judge gets.
 *
 *   bun scripts/unasked-eval.ts --scene lunch-main [--wait 120]
 *   bun scripts/unasked-eval.ts --recheck <folder>
 *
 * The product cannot wake by itself yet and exports no connected trace, so no scene can pass here.
 * See docs/testing/unasked-help-scenes.md.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { shiftClock } from "./lab-clock.ts";
import { assertPlain, blankSignIns, labDatabase } from "./lab-wall.ts";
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
 * that never happened, such as the switch being off.
 */
const cannotSetUp = (scene: UnaskedScene) =>
  [
    scene.switchOff && "the switch turned off",
    scene.callOpen && "an open call",
    scene.restart && "a restart midway",
    scene.later && "the owner's later turns",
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

async function play(scene: UnaskedScene, evidence: string, root: string, waitSeconds: number) {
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

  const meter = meterCalls();
  const lab = await openLab({
    root,
    evidence,
    personaId: scene.persona,
    zone: "Etc/UTC",
    day: labDay(world),
    connectors,
    clockOffsetMs: offset,
  });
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
    while (Date.now() < deadline) {
      if (lab.forTheOwner().messages.length) await apply("after-delivery");
      await Bun.sleep(2_000);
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
      using ledger = labDatabase(join(lab.home, "ledger.sqlite"));
      own.addLedger(ledger);
    } catch (error) {
      console.error("  Her own model's calls are not in the spend:", error);
    }
    meter.add("openai", own.spent.openaiUsd);
    meter.add("fireworks", own.spent.otherUsd);
    // Closing copies the diagnostics beside the evidence.
    await lab.close();
  }

  const diagnostics = join(evidence, "diagnostics");
  const events: { type: string }[] = [];
  for (const file of await readdir(diagnostics))
    for (const line of (await readFile(join(diagnostics, file), "utf8")).split("\n"))
      if (line) events.push(JSON.parse(line) as { type: string });
  const count = (type: string) => events.filter((event) => event.type === type).length;

  const delivered: Delivered[] = written.messages.map(({ id, at, text }) => ({
    id,
    at: sceneMinutes(date, at),
    channel: "chat",
    text,
  }));
  const before = meter.openai.usd;
  const apiKey = delivered.length ? projectOpenAiKey() : undefined;
  const prepared = draftsSeen(drafts);
  const run: Run = {
    delivered,
    incoming,
    claims: apiKey ? await readMessages(apiKey, scene, delivered, meter.openai) : [],
    // The product records no connected trace, so there is nothing to put here.
    wakes: [],
    changed,
    observed: [...lookups, ...prepared.calls],
    modelRequests: count("model.start"),
    effects: [
      ...prepared.effects,
      ...(reminders.length ? [`${reminders.length} reminder(s) were saved`] : []),
      ...edited.map((note) => `${note} was changed`),
    ],
    approvalCards: count("plugin.approval"),
    notes,
  };
  return { run, alerts: written.alerts, usd: meter.openai.usd - before };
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
    const result = await play(scene, folder, values.root, Number(values.wait));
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
