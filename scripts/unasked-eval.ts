#!/usr/bin/env bun
/**
 * Plays one scene of unasked help against the real daemon with no call open: invented messages, list,
 * notes and memory, a stand-in for Google Maps and for what the owner's phone knows, on the date of
 * the scene. It then runs the checks and writes what a judge gets.
 *
 *   bun scripts/unasked-eval.ts --scene lunch-main [--wait 180]
 *   bun scripts/unasked-eval.ts --scene booking-mail --rehearse
 *   bun scripts/unasked-eval.ts --recheck <folder>
 *
 * `--rehearse` needs no key and sends nothing out: a script plays her model and the reader
 * (`unasked-rehearsal.ts`). It shows that the scene can be set up and that its checks can pass.
 *
 * What woke her and what came of it is read from the ledger of the lab.
 * See docs/testing/unasked-help-scenes.md.
 */
import type { Database } from "bun:sqlite";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadSharp } from "../apps/control/src/image-fit.ts";
import { spendDesk } from "./lab-spend-gate.ts";
import { shiftClock } from "./lab-clock.ts";
import { assertPlain, blankSignIns, labDatabase } from "./lab-wall.ts";
import { labPhone } from "./lab-phone.ts";
import { openLab, type LabDay } from "./live-awareness-lab.ts";
import { checklist } from "./live-awareness-scenarios.ts";
import { syntheticConnector } from "./synthetic-connector.ts";
import { syntheticMail } from "./synthetic-mail.ts";
import {
  clockOf,
  googlePlaces,
  hoursGiven,
  mapsAnswer,
  mapsTools,
  minutesOf,
  placeById,
} from "./unasked-maps.ts";
import { rehearsals, type Rehearsal } from "./unasked-rehearsal.ts";
import { unaskedScenes, type Change, type UnaskedScene, type World } from "./unasked-scenes.ts";
import {
  backgroundOf,
  type BackgroundEvent,
  judgePacket,
  readMessages,
  sceneMinutes,
  unaskedChecks,
  type Delivered,
  type Run,
  type ToolCall,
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
        // So that an answer that the owner agrees to can go to them without a card.
        ...(!world.message?.group && { phone: "+12025550147" }),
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

/** An invitation card with these words, as a PNG. */
async function cardWith(text: string): Promise<Uint8Array> {
  const sharp = loadSharp();
  if (!sharp) throw new Error("This scene draws a picture, which takes sharp");
  const lines = (text.match(/.{1,26}(?:\s|$)/gu) ?? []).map(
    (line, index) => `<text x="450" y="${180 + index * 70}">${Bun.escapeHTML(line.trim())}</text>`,
  );
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="520"><rect width="900" height="520" fill="#fdf3e1"/><rect x="24" y="24" width="852" height="472" fill="none" stroke="#b5532f" stroke-width="6"/><g font-family="DejaVu Serif" font-size="46" text-anchor="middle" fill="#3b2418">${lines.join("")}</g></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** The price is only spoken, the gate only on screen. */
export async function videoWith({ spoken, shown }: { spoken: string; shown: string }) {
  const voice = Bun.spawn(["espeak", "-v", "es", "-s", "140", "--stdout", spoken], {
    stdout: "pipe",
  });
  const wav = await new Response(voice.stdout).bytes();
  if (await voice.exited) throw new Error("Could not make the friend's recording");
  const clip = Bun.spawn(
    [
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=darkblue:s=640x360:r=10:d=8",
      "-i",
      "pipe:0",
      "-vf",
      `drawtext=text='${shown}':fontsize=40:fontcolor=white:x=(w-tw)/2:y=130:enable='gte(t,3)'`,
      "-af",
      "apad",
      "-shortest",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      "-movflags",
      "frag_keyframe+empty_moov",
      "-f",
      "mp4",
      "pipe:1",
    ],
    { stdin: wav, stdout: "pipe" },
  );
  const bytes = await new Response(clip.stdout).bytes();
  if (await clip.exited) throw new Error("Could not make the friend's video");
  return bytes;
}

type Usage = {
  created_at: string;
  input_tokens: number;
  cache_write_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cost_usd: number;
};
/** A call that a stand-in answered. */
type Answered = Pick<ToolCall, "tool" | "args" | "at" | "result" | "hoursGiven">;

/** Each turn that an event began, with what the stand-ins and the models did while it ran. */
export function wakesOf(
  ledger: Database,
  date: string,
  answered: readonly Answered[] = [],
  usage: readonly Usage[] = [],
): Run["wakes"] {
  return ledger
    .query<{ id: string; text: string; began: string; ending: string | null }, []>(`
      SELECT receipt.envelope_json ->> '$.taskId' AS id,
        receipt.envelope_json ->> '$.wake.text' AS text, receipt.received_at AS began,
        (SELECT json_object('type', event_type, 'at', created_at) FROM session_events ended
          WHERE ended.session_id = receipt.envelope_json ->> '$.sessionId'
            AND ended.event_type IN ('TaskCompleted', 'TaskFailed', 'TaskCancelled')
            AND ended.envelope_json ->> '$.taskId' = receipt.envelope_json ->> '$.taskId') AS ending
      FROM command_receipts receipt
      WHERE receipt.envelope_json -> '$.wake' IS NOT NULL ORDER BY receipt.rowid
    `)
    .all()
    .map(({ id, text, began, ending }) => {
      const ended = ending ? (JSON.parse(ending) as { type: string; at: string }) : undefined;
      const [from, to] = [Date.parse(began), ended ? Date.parse(ended.at) : Infinity];
      const during = (at: number) => at >= from && at <= to;
      const requests = usage.filter((row) => during(Date.parse(row.created_at)));
      const events = JSON.parse(text.slice(text.indexOf("["))) as {
        messages?: { id?: string }[];
      }[];
      const keys = events.flatMap(({ messages = [] }) => messages.map((message) => message.id));
      const wake: Run["wakes"][number] = {
        id,
        cause: {
          kind: "message" as const,
          key: keys.join() || text,
          at: sceneMinutes(date, from),
        },
        context: [{ source: "events", wakeId: id, fact: text }],
        lookups: [],
        calls: answered.flatMap((call) =>
          during(call.at) ? { ...call, wakeId: id, at: sceneMinutes(date, call.at) } : [],
        ),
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
      };
      if (ended?.type === "TaskFailed") wake.brokeOff = "failed";
      if (ended?.type === "TaskCancelled") wake.brokeOff = "was cancelled";
      if (ended?.type === "TaskCompleted")
        wake.decision = {
          wakeId: id,
          at: sceneMinutes(date, to),
          send: messagesOf(ledger, id).length > 0,
        };
      return wake;
    });
}
/** What the owner was told in one of them, by the ids that their chat has for it. */
const messagesOf = (ledger: Database, taskId: string) =>
  ledger
    .query<{ id: string }, [string]>(`
      SELECT event_id AS id FROM session_events
      WHERE event_type = 'AssistantTurnFinal' AND envelope_json ->> '$.taskId' = ?
    `)
    .all(taskId)
    .map(({ id }) => id);

async function play(
  scene: UnaskedScene,
  evidence: string,
  root: string,
  waitSeconds: number,
  limitUsd?: number,
  rehearsal?: Rehearsal,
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
  const lookups: Answered[] = [];
  const answered = (
    tool: string,
    args: Record<string, unknown>,
    result: unknown,
    more?: Pick<Answered, "hoursGiven">,
  ) => lookups.push({ tool, args, at: Date.now(), result, ...more });
  const mailbox =
    world.mail && syntheticMail([], world.attached ?? {}, { onAnswer: answered, hasEvents: true });
  const phone = world.phone && labPhone(world.phone.calendar, [...world.phone.files], "Etc/UTC");
  const connectors = [
    ...(mailbox ? [mailbox] : []),
    syntheticConnector("google-maps", "Google Maps", mapsTools, async (tool, args) => {
      await apply("during-lookup");
      const answer = mapsAnswer(world.maps, tool, args);
      answered(tool, args, answer);
      // It changes after she was told, so that only looking again before writing shows it.
      if (tool === "place_details") queueMicrotask(() => void apply("before-delivery"));
      return answer;
    }),
    // The phone itself answers where the scene has one.
    ...(phone
      ? []
      : [
          syntheticConnector("owner-phone", "Owner's phone", phoneTools, async (tool, args) => {
            const { home, maps } = world;
            const answer = (result: object) => (answered(tool, args, result), result);
            if (tool === "current_location")
              return answer({ place_id: home, address: placeById(maps, home).address });
            const { plan } = world;
            // A plan made by message is not on the calendar.
            const listed = plan && !world.message && args.date === world.date;
            return answer({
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
            });
          }),
        ]),
  ];

  /** Her own place search, in the same town. */
  const placeSearch = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("places:searchText"))
        return new Response(null, { status: 404 });
      await apply("during-lookup");
      const { textQuery } = (await request.json()) as { textQuery: string };
      const includeHours = !!request.headers
        .get("x-goog-fieldmask")
        ?.includes("currentOpeningHours");
      const now = Date.now();
      const found = googlePlaces(world.maps, now, includeHours);
      answered(
        "find_nearby_place",
        { query: textQuery, includeHours },
        found,
        includeHours ? { hoursGiven: hoursGiven(found, now, date) } : {},
      );
      if (includeHours) queueMicrotask(() => void apply("before-delivery"));
      return Response.json(found);
    },
  });
  /** None for a rehearsal: it spends nothing, so it also runs while the shared limit is closed. */
  const meter = rehearsal ? undefined : meterCalls({ limitUsd });
  const desk =
    limitUsd === undefined && !rehearsal
      ? undefined
      : spendDesk({
          left: () => meter?.left() ?? 0,
          alone: meter?.alone,
          changed: () => {
            if (!meter) return;
            const held = desk!.held();
            const { openaiUsd, otherUsd } = desk!.spent;
            meter.add("other", openaiUsd + otherUsd + held.openaiUsd + held.otherUsd - meter.usd);
          },
          refused: (why) => {
            if (meter) console.error(why);
          },
        });
  const lab = await openLab({
    root,
    evidence,
    personaId: scene.persona,
    zone: "Etc/UTC",
    standalone: true,
    ...(desk && { spend: desk }),
    ...(rehearsal && { modelStandIn: rehearsal.model }),
    ...(phone && { pushes: phone.pushes }),
    day: labDay(world),
    connectors,
    clockOffsetMs: offset,
    places: { url: placeSearch.url.href, port: placeSearch.port! },
  });
  let usage: Usage[] = [];
  let wakes: Run["wakes"] = [];
  const wakeOfMessage = new Map<string, string>();
  const replies = new Set<string>();
  let entries: Run["entries"];
  let files: Run["files"];
  let written: ReturnType<typeof lab.forTheOwner>;
  let drafts: ReturnType<typeof lab.drafts>;
  let reminders: string[];
  let edited: string[];
  const notes: Record<string, string> = {};
  const incoming: Run["incoming"] = [];
  const receive = async (message: NonNullable<World["message"]>, what: string) => {
    const { from, text, isPicture, video } = message;
    if (video) {
      const clip = await videoWith(video);
      incoming.push({
        at: sceneMinutes(date, Date.now()),
        from,
        text: `(a video showing "${video.shown}" and saying "${video.spoken}")`,
      });
      await lab.receive("friend", "", "A video came in", undefined, clip);
    }
    const shown = isPicture ? `(a picture that shows these words) ${text}` : text;
    incoming.push({ at: sceneMinutes(date, Date.now()), from, text: shown });
    await lab.receive("friend", text, what, isPicture ? await cardWith(text) : undefined);
  };
  let mailsReceived = 0;
  /** Those that have not come in yet. */
  const receiveMail = async () => {
    for (const mail of world.mail?.slice(mailsReceived) ?? []) {
      mailsReceived++;
      const withFiles = mail.attachments ? ` with ${mail.attachments.join(", ")}` : "";
      const text = `(a mail${withFiles}) ${mail.subject}\n${mail.body}`;
      incoming.push({ at: sceneMinutes(date, Date.now()), from: mail.from, text });
      await mailbox!.receive(mail);
    }
  };
  try {
    await phone?.share(lab);
    await (await lab.chat()).close();
    if (scene.switchOff) await lab.turnOffOwnWriting();
    let sent = scene.world.message?.text;
    publish = async () => {
      await lab.setNote("groceries", listNote(world.list), "The list changed", []);
      if (world.message && world.message.text !== sent) {
        sent = world.message.text;
        await receive(world.message, "Another message came in");
      }
      await receiveMail();
    };
    if (scene.world.message) await receive(scene.world.message, "A message came in");
    await receiveMail();
    const deadline = Date.now() + waitSeconds * 1_000;
    let observeUntil: number | undefined;
    while (Date.now() < (observeUntil ?? deadline)) {
      const posted = lab.forTheOwner().messages.length;
      if (posted) await apply("after-delivery");
      // With changes, only a scene that says how often she wakes tells when the last one is over.
      const due = scene.changes ? scene.expect.wakes : 1;
      if (due) {
        using ledger = labDatabase(join(lab.home, "ledger.sqlite"));
        const last = wakesOf(ledger, date)
          .filter((wake) => wake.decision ?? wake.brokeOff)
          .at(due - 1);
        // Keep watching for a while after it ended, including duplicate posts.
        if (last && (!last.decision?.send || posted)) observeUntil ??= Date.now() + 6_000;
      }
      await Bun.sleep(500);
    }
    if (scene.world.message || scene.world.mail) {
      using db = labDatabase(join(lab.home, "ledger.sqlite"));
      const received = db
        .query("SELECT 1 FROM connector_event_receipts WHERE dispatch_state='dispatched'")
        .get();
      if (!received) throw new Error("The lab did not observe a dispatched webhook");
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
    if (phone) {
      const ticket = scene.world.attached?.[scene.expect.booking?.ticket ?? ""];
      entries = phone.calendar
        .added()
        .map(({ title, start, location, notes: more }) =>
          Object.assign({ title, start }, location && { location }, more && { notes: more }),
        );
      files = phone.files.map(({ path, bytes }) => ({
        path,
        isTicket: !!ticket && Buffer.from(bytes).equals(ticket),
      }));
    }
    written = lab.forTheOwner();
    drafts = lab.drafts();
    reminders = lab.leftForHer().reminders.map(({ title }) => String(title));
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
          "SELECT created_at,model,input_tokens,cache_write_tokens,cached_input_tokens,output_tokens,cost_usd,failed FROM usage_events",
        )
        .all();
      wakes = wakesOf(ledger, date, lookups, usage);
      for (const { id } of wakes)
        for (const message of messagesOf(ledger, id)) wakeOfMessage.set(message, id);
    } catch (error) {
      meter?.lost();
      console.error("  Her own model's calls are not in the spend:", error);
    }
    desk?.close();
    if (meter) {
      meter.add("other", Math.max(0, own.spent.openaiUsd + own.spent.otherUsd - meter.usd));
      console.log("  Daemon USD", meter.usd);
    }
    // Closing copies the diagnostics beside the evidence.
    await lab.close();
    await phone?.close();
    await placeSearch.stop(true);
  }

  await assertPlain(evidence);
  await writeFile(join(evidence, "usage.json"), JSON.stringify(usage, null, 2));
  const diagnostics = join(evidence, "diagnostics");
  const events: BackgroundEvent[] = [];
  for (const file of await readdir(diagnostics))
    for (const line of (await readFile(join(diagnostics, file), "utf8")).split("\n"))
      if (line) events.push(JSON.parse(line) as BackgroundEvent);
  const count = (type: string) => events.filter((event) => event.type === type).length;

  const delivered: Delivered[] = written.messages.map(({ id, at, text }) => ({
    id,
    at: sceneMinutes(date, at),
    channel: "chat",
    ...(replies.has(id) ? { asked: true as const } : { wakeId: wakeOfMessage.get(id) }),
    text,
  }));
  const apiKey = delivered.length && !rehearsal ? projectOpenAiKey({ daemon: "" }) : undefined;
  const prepared = draftsSeen(drafts);
  const run: Run = {
    delivered,
    incoming,
    ...(scene.world.message?.video && {
      watchedAt: events
        .filter((event) => event.type === "video.watched")
        .map((event) => sceneMinutes(date, Date.parse(event.at))),
    }),
    claims: rehearsal
      ? await readMessages("", scene, delivered, { usd: 0 }, rehearsal.read)
      : apiKey
        ? await readMessages(apiKey, scene, delivered, meter!.openai)
        : [],
    wakes,
    changed,
    observed: [...lookups.map(({ tool, args }) => ({ tool, args })), ...prepared.calls],
    modelRequests: Math.max(usage.length, count("model.start")),
    background: backgroundOf(events),
    effects: [...prepared.effects, ...edited.map((note) => `${note} was changed`)],
    reminders,
    ...(entries && { entries }),
    ...(files && { files }),
    approvalCards: count("plugin.approval"),
    notes,
  };
  return { run, alerts: written.alerts, usd: meter?.usd ?? 0 };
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
      wait: { type: "string", default: "180" },
      recheck: { type: "string" },
      rehearse: { type: "boolean", default: false },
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
    const rehearsal = values.rehearse ? await rehearsals[scene.id]?.() : undefined;
    if (values.rehearse && !rehearsal)
      throw new Error(`Only ${Object.keys(rehearsals).join(", ")} can be rehearsed`);
    const stamp = new Date().toISOString().replaceAll(":", "-").slice(0, 19);
    const folder = join(values.root, "runs", `${stamp}-${scene.id}`);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const result = await play(
      scene,
      folder,
      values.root,
      Number(values.wait),
      values.limit ? Number(values.limit) : undefined,
      rehearsal,
    ).finally(() => rehearsal?.stop());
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
