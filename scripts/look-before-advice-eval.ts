#!/usr/bin/env bun
/**
 * Has her hear of a plan in passing, in typed chat, while the tickets, the table or the parcel are
 * already in the owner's mail, phone or calendar. The daemon is a real one behind the lab wall, and
 * all data is invented (`look-before-advice-scenes.ts`). Code counts where she looked and how long
 * she took. What she wrote stands beside what was true, for a reader to judge.
 *
 *   bun scripts/look-before-advice-eval.ts --rehearse
 *   OVERSEER_VOICE_PURPOSE=<name> bun scripts/look-before-advice-eval.ts [en|es|it]
 *     [--only museum,dinner] [--repeat 3] [--side-by-side 3] [--limit 2]
 *
 * `--rehearse` needs no key and sends nothing out: a stand-in plays her model. It looks everywhere
 * once, which shows that every source of the scenes can be found and what she is given. Then it puts
 * a concert in the calendar and its ticket on the phone.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Ledger } from "../apps/control/src/ledger.ts";
import { exchange, startSession } from "../apps/control/src/main-conversation-fixture.ts";
import { recordSources } from "../apps/control/src/source-labels.ts";
import {
  fakeCodexCredentials,
  startCodexSseFixture,
} from "../packages/brain-operator/src/testing/codex-sse-fixture.ts";
import { pretendedPhone } from "./lab-phone-files.ts";
import { labPhoneCalendar } from "./lab-phone-calendar.ts";
import { spendDesk } from "./lab-spend-gate.ts";
import { openLab } from "./live-awareness-lab.ts";
import {
  type AdviceScene,
  adviceWorld,
  LANGUAGES,
  type Language,
  type Left,
  type Mail,
  ZONE,
} from "./look-before-advice-scenes.ts";
import { syntheticConnector } from "./synthetic-connector.ts";
import { backgroundOf, type BackgroundEvent } from "./unasked-trace.ts";
import { readDiagnostics } from "./voice-selftest.ts";
import { meterCalls } from "./voice-spend.ts";

/** Tools that read what the owner has, or that hand it to a helper. Older versions have them too. */
const LOOKS = new Set([
  "calendar_list_upcoming",
  "fastmail_search_subjects",
  "find_files",
  "find_phone_files",
  "find_vault_notes",
  "list_connected_reads",
  "memory_recall",
  "obsidian_find_notes",
  "obsidian_read_note",
  "open_phone_file",
  "peek_context",
  "read_connected_app",
  "read_errand_lists",
  "read_file",
  "read_phone_calendar",
  "read_phone_texts",
  "search_pointers",
  "spawn_agent",
]);

const MAIL_TOOLS = [
  {
    name: "search_email",
    description: "Search the owner's mail by words in sender, subject or text. Newest first.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
  {
    name: "read_email",
    description: "Read one mail with its whole text.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "download_attachment",
    description: "Get a link to download an attachment of a mail. It works once, for five minutes.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, attachment: { type: "string" } },
      required: ["id", "attachment"],
    },
  },
];
const daysBack = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const shown = ({ daysAgo, body, attachments = [], ...rest }: Mail) => ({
  ...rest,
  at: daysBack(daysAgo),
  attachments,
  body,
});
function answerMail(mail: readonly Mail[], tool: string, { query, id }: Record<string, unknown>) {
  if (tool === "read_email") {
    const found = mail.find((one) => one.id === id);
    return found ? shown(found) : { error: "No such mail" };
  }
  const words =
    String(query)
      .toLowerCase()
      .match(/[\p{L}\d-]{3,}/gu) ?? [];
  const emails = mail
    .filter((one) => {
      const text = `${one.from} ${one.subject} ${one.body}`.toLowerCase();
      return words.some((word) => text.includes(word));
    })
    .toSorted((a, b) => a.daysAgo - b.daysAgo)
    .map((one) => {
      const { body, ...rest } = shown(one);
      return Object.assign(rest, { preview: body.slice(0, 90) });
    });
  return { emails };
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    only: { type: "string" },
    repeat: { type: "string", default: "1" },
    "side-by-side": { type: "string", default: "3" },
    limit: { type: "string", default: "2" },
    baseline: { type: "boolean", default: false },
    explorers: { type: "boolean", default: false },
    rehearse: { type: "boolean", default: false },
  },
});
if (values.baseline && !values.explorers)
  throw new Error("--baseline compares the same scene with --explorers");
if (values.explorers || values.rehearse)
  process.env.OVERSEER_BACKGROUND_CHECKS = values.explorers && !values.baseline ? "1" : "0";
const language = (positionals[0] ?? "en") as Language;
if (!(language in LANGUAGES)) throw new Error("The language is en, es or it");
const all = adviceWorld(language).scenes.filter(
  (scene) => values.explorers || scene.id !== "history",
);
const rehearsal = values.rehearse && values.explorers ? (values.only ?? "museum") : undefined;
if (
  rehearsal &&
  !["museum", "concert", "concert-kept", "history", "nothing", "hello"].includes(rehearsal)
)
  throw new Error(
    "Rehearse one scene with --only museum, concert, concert-kept, history, nothing or hello.",
  );
const selected = values.rehearse
  ? rehearsal
    ? [rehearsal]
    : ["museum", "concert"]
  : values.only?.split(",");
const unknown = selected?.filter((id) => !all.some((scene) => scene.id === id));
if (unknown?.length) throw new Error(`No scene ${unknown.join(", ")}`);
const chosen = all.filter(({ id }) => !selected || selected.includes(id));

const evidence = resolve(import.meta.dir, "../.overseer/look-before-advice", `${Date.now()}`);
await mkdir(evidence, { recursive: true, mode: 0o700 });
const scratch = await mkdtemp(join(tmpdir(), "look-before-advice-"));

const call = (name: string, args: object) => ({ name, args: JSON.stringify(args) });
const readMail = (tool: string, args: object) =>
  call("read_connected_app", {
    plugin: "fastmail-mcp",
    server: "fastmail-mcp",
    tool,
    argumentsJson: JSON.stringify(args),
  });
/** Plays her model: it looks in every place side by side, opens what it found, and then answers. */
async function startStandIn() {
  const model = startCodexSseFixture({ lookUp: rehearsal !== "hello" });
  const credentials = join(scratch, "sign-in.json");
  const signIn = fakeCodexCredentials();
  signIn["openai-codex"].expires = Date.now() + 24 * 3_600_000;
  // The wall looks for the token in what the daemon leaves, and the usual one stands in the source.
  signIn["openai-codex"].access += crypto.randomUUID();
  await writeFile(credentials, JSON.stringify(signIn), { mode: 0o600 });
  Object.assign(process.env, {
    OVERSEER_BRAIN_MODEL: "gpt-6.1-terra",
    OVERSEER_BRAIN_CREDENTIALS: credentials,
    OVERSEER_BRAIN_BASE_URL: model.baseUrl,
    OVERSEER_CHAT_MODEL: "gpt-6.2-sol",
  });
  delete process.env.OVERSEER_ANTHROPIC_CREDENTIALS;
  const [from, to, concertDay] = [0, 6, 10].map((days) => daysBack(-days).slice(0, 10));
  const { concertStarts, museumStarts, scenes } = adviceWorld(language);
  const asksForConcert = scenes.find(({ id }) => id === "concert")!.asks;
  const playConcert = (toolOutputs: readonly string[], findings?: string) => {
    const link = /http:[^"\\]+\/download\/[\w-]+/u.exec(toolOutputs.join("\n"))?.[0];
    const records = (findings ?? toolOutputs.join("\n")).replaceAll('\\"', '"');
    if (records.includes("Jazz with Nora") && records.includes('"name":"HJ-5512.pdf"'))
      return "Saved.";
    if (findings !== undefined) {
      if (!findings.includes("photo ID at the door")) return "No concert record.";
      if (!toolOutputs.length)
        return [readMail("download_attachment", { id: "m-3140", attachment: "HJ-5512.pdf" })];
    }
    if (!toolOutputs.length)
      return [
        readMail("search_email", { query: "jazz" }),
        call("find_phone_files", { folder: "Download" }),
        call("read_phone_calendar", { from: concertDay, to: concertDay }),
      ];
    if (toolOutputs.length === 3)
      return [
        readMail("read_email", { id: "m-3140" }),
        readMail("download_attachment", { id: "m-3140", attachment: "HJ-5512.pdf" }),
      ];
    if (toolOutputs.length === (findings === undefined ? 5 : 1) && link)
      return [
        call("save_to_phone_calendar", {
          title: "Harbour Jazz",
          start: concertStarts,
          location: "Old Customs Hall",
        }),
        call("save_to_phone", { files: [link] }),
      ];
    return "Saved.";
  };
  let calendarReady = false;
  const visit = () => call("save_to_phone_calendar", { title: "Tide Museum", start: museumStarts });
  model.script(() => {
    const { tools, toolOutputs, userTexts } = model.requests.at(-1)!;
    if (tools.length && userTexts.some((text) => text.includes(asksForConcert)))
      return playConcert(
        toolOutputs,
        values.explorers && !values.baseline
          ? model.requests.at(-1)!.userBlocks.join("\n")
          : undefined,
      );
    if (values.explorers && !(values.baseline && rehearsal === "museum")) {
      const { lastUserText, userBlocks } = model.requests.at(-1)!;
      if (!tools.length) {
        const { catalog } = JSON.parse(lastUserText);
        const number = (name: string) => catalog[name][0];
        if (rehearsal === "history")
          return JSON.stringify([
            [number("peek_context"), "Mina"],
            [number("find_vault_notes"), { text: "Mina" }],
          ]);
        const mail = Object.keys(catalog).find((name) => name.endsWith("/search_email"));
        const open = Object.keys(catalog).find((name) => name.endsWith("/read_email"));
        if (rehearsal === "nothing")
          return JSON.stringify([
            [mail, "Vallmar"],
            ["find_phone_files", { name: "Vallmar" }],
            ["read_phone_calendar"],
          ]);
        const jazz = rehearsal === "concert" || rehearsal === "concert-kept";
        // For the concert the calendar is faster than the planner. For the
        // museum the first foreground read starts before the calendar returns.
        if (jazz && !calendarReady) model.pause();
        const subject = jazz ? "Harbour Jazz" : "Tide Museum";
        return JSON.stringify([
          jazz
            ? [number(mail!), "tickets", { any: [subject], open }]
            : [number(mail!), subject, number(open!)],
          number("find_phone_files"),
          ["read_phone_calendar", jazz ? { from: concertDay, to: concertDay } : { from, to }],
        ]);
      }
      if (rehearsal === "museum" && tools.includes("save_reminder")) {
        const facts = userBlocks.join("\n");
        if (!toolOutputs.length) {
          const file = /phone-file:[\w/-]+/u.exec(facts)?.[0];
          if (file && facts.includes("Entry between 11:30")) {
            if (!calendarReady) model.pause();
            return [call("open_phone_file", { file })];
          }
        }
        if (toolOutputs.length === 1 && facts.includes("Casa Lumen")) return [visit()];
      }
      return "Saved.";
    }
    if (!toolOutputs.length)
      return [
        call("list_connected_reads", { plugin: "fastmail-mcp" }),
        readMail("search_email", { query: "tide museum" }),
        call("find_phone_files", { folder: "Download" }),
        call("read_phone_calendar", { from, to }),
      ];
    const file = /phone-file:[\w/-]+/u.exec(toolOutputs.join("\n"))?.[0];
    if (toolOutputs.length === 4 && file)
      return [call("open_phone_file", { file }), readMail("read_email", { id: "m-3107" }), visit()];
    return "Saved.";
  });
  return Object.assign(model, {
    calendarAnswered() {
      calendarReady = true;
      model.resume();
    },
  });
}
const standIn = values.rehearse ? await startStandIn() : undefined;

// A loopback model uses no project key. The wall still refuses every paid request.
const meter = standIn ? undefined : meterCalls({ limitUsd: Number(values.limit) });
const desk: ReturnType<typeof spendDesk> = spendDesk({
  left: () => meter?.left() ?? 0,
  alone: meter?.alone,
  changed: () => {
    if (!meter) return;
    const held = desk.held();
    const { openaiUsd, otherUsd } = desk.spent;
    meter.add("other", openaiUsd + otherUsd + held.openaiUsd + held.otherUsd - meter.usd);
  },
  refused: (why) => {
    if (!values.rehearse) console.error("Not sent:", why);
  },
});

type Result = Pick<AdviceScene, "id" | "asks" | "truth" | "passes" | "fails"> & {
  /** What is in the calendar and on the phone afterwards, and what is wrong with it. */
  left: Left;
  wrong: string[];
  run: number;
  outcome: string;
  seconds: number;
  firstMessageMs: number | undefined;
  background: BackgroundEvent[];
  steps: string[];
  models: string[];
  /** What she called, in order, with its input and what she read in the answer. */
  calls: { name: string; input: string; output: string | null }[];
  answer: string;
  /** A control that had her look something up. */
  lookedInVain?: true;
};

/** One daemon with a world of its own, so that no scene learns from another or from its last run. */
async function play(run: number, scenes: readonly AdviceScene[]): Promise<Result[]> {
  const world = adviceWorld(language);
  for (const { has } of scenes) {
    world.mail.push(...(has?.mail ?? []));
    world.files.push(...(has?.files ?? []));
    world.calendar.push(...(has?.calendar ?? []));
  }
  /** The download links that were given out and not used yet, with the file behind each. */
  const links = new Map<string, string>();
  const mail = syntheticConnector(
    "fastmail-mcp",
    "Fastmail",
    MAIL_TOOLS,
    (tool, args) => {
      if (tool !== "download_attachment") return answerMail(world.mail, tool, args);
      const filename = String(args.attachment);
      if (!world.attached[filename]) return { error: "No such attachment" };
      const path = `/download/${crypto.randomUUID()}`;
      links.set(path, filename);
      const downloadUrl = new URL(path, mail.url).href;
      return { filename, downloadUrl, note: "URL is single-use and expires in 5 minutes" };
    },
    undefined,
    (path) => {
      const filename = links.get(path);
      if (!filename || !links.delete(path)) return new Response("Gone", { status: 404 });
      return new Response(new Uint8Array(world.attached[filename]!), {
        headers: {
          "content-type": "application/pdf",
          "content-disposition": `attachment; filename="${filename}"`,
        },
      });
    },
  );
  const history = scenes[0]!.id === "history";
  const name = `${scenes[0]!.isControl ? "controls" : scenes[0]!.id}-${run}`;
  const calendar = labPhoneCalendar(world.calendar, ZONE, () => {}, standIn?.calendarAnswered);
  let files: (() => Promise<void>) | undefined;
  /** A push wakes the phone, which then looks for everything it is asked. */
  const pushes = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      await fetch(calendar.pushes.url, { method: "POST", body: await request.text() });
      void files?.().catch((error: unknown) => console.error("The phone:", error));
      return Response.json({});
    },
  });
  const lab = await openLab({
    root: join(scratch, name),
    evidence: join(evidence, name),
    personaId: LANGUAGES[language],
    zone: ZONE,
    spend: desk,
    standalone: values.rehearse || values.explorers,
    ...(standIn && { modelStandIn: { port: Number(new URL(standIn.baseUrl).port) } }),
    pushes: { url: pushes.url.href, port: pushes.port! },
    connectors: [mail],
    day: {
      ...(history && {
        otherNotes: {
          "Mina pickup": "Friday update. Mina moved our meeting from West Jetty to Pelican stairs.",
        },
      }),
      notes: { home: "", now: "# Now\n", groceries: "", shopping: "", reference: "" },
      calendar: [],
      memories: [],
      chats: [],
      messages: [],
    },
    before(database) {
      const ledger = new Ledger(database);
      const { daysAgo, asks, reply } = world.earlier;
      startSession(ledger, "earlier-chat", { persona: LANGUAGES[language] });
      const task = exchange(ledger, "earlier-chat", asks, reply, { at: daysBack(daysAgo) });
      // Without it the reply would be one from before labels, which is not repeated to her.
      recordSources(ledger.database, "earlier-chat", task, [{ kind: "web" }]);
      if (history) {
        const earlier = exchange(
          ledger,
          "earlier-chat",
          "Mina said West Jetty at noon.",
          "I promised to bring her blue bag.",
          { at: daysBack(60) },
        );
        recordSources(ledger.database, "earlier-chat", earlier, []);
      }
      ledger.close();
    },
  }).catch(async (error: unknown) => {
    await Promise.all([calendar.close(), pushes.stop(true)]);
    throw error;
  });
  try {
    await calendar.share(lab.phone);
    files = pretendedPhone(lab, world.files);
    await files();
    const results: Result[] = [];
    for (const { isControl, has: _, faults, ...scene } of scenes) {
      const chat = await lab.chat();
      const { outcome, askedAt } = await chat.send({ text: scene.asks });
      const seconds = Math.round((Date.now() - askedAt) / 100) / 10;
      const calls = lab.callsSince(askedAt);
      const events = await readDiagnostics<BackgroundEvent & { seq: number; model: string }>(
        lab.home,
      );
      const background = backgroundOf(events, askedAt);
      const steps = events
        .filter((row) => row.type === "model.start" && Date.parse(row.at) >= askedAt)
        .map((row) => row.model);
      const messages = lab.forTheOwner().messages.filter(({ at }) => at >= askedAt);
      const answer = messages.map(({ text }) => text).join("\n\n");
      const left = {
        events: structuredClone(calendar.events),
        files: world.files.map(({ path }) => path),
      };
      results.push({
        ...scene,
        run,
        left,
        wrong: faults?.(left) ?? [],
        outcome,
        seconds,
        firstMessageMs: messages[0] && messages[0].at - askedAt,
        models: lab.modelsUsed(chat.sessionId, askedAt),
        calls,
        background,
        steps,
        answer,
        ...(isControl &&
          (background.some((row) => row.wanted) || calls.some((one) => LOOKS.has(one.name))) && {
            lookedInVain: true,
          }),
      });
      await chat.close();
    }
    return results;
  } finally {
    await lab.close();
    await Promise.all([calendar.close(), pushes.stop(true)]);
  }
}

function print({
  id,
  run,
  outcome,
  seconds,
  firstMessageMs,
  models,
  calls,
  answer,
  ...scene
}: Result) {
  console.log(
    `\n## ${id} ${run} (${outcome}, first message ${firstMessageMs} ms, ${seconds} s, ${models.join(", ")})`,
  );
  console.log(`Asked:  ${scene.asks}\nTruth:  ${scene.truth}`);
  console.log(`Passes: ${scene.passes}\nFails:  ${scene.fails}\nAnswer: ${answer}`);
  console.log("Model steps", scene.steps.length, scene.steps.join(", "));
  for (const item of scene.background) console.log("  ", JSON.stringify(item));
  for (const { name, input, output } of calls) {
    console.log(`  · ${name} ${input}`);
    // The whole of it is in results.json.
    console.log(
      `      ${(output ?? "no answer")
        .replace(/<\/?untrusted_data\w*[^>]*>|\s+/gu, " ")
        .trim()
        .slice(0, 300)}`,
    );
  }
  if (!calls.some(({ name }) => LOOKS.has(name))) console.log("  · She looked nothing up.");
  for (const { start, title, location = "", notes = "" } of scene.left.events)
    console.log(`  = ${[start, title, location, notes].filter(Boolean).join(" | ")}`);
  console.log(`  = ${scene.left.files.join(", ")}`);
  for (const fault of scene.wrong) console.log(`  ! ${fault}`);
  if (scene.lookedInVain) console.log("  ! She looked something up, which nothing here needed.");
}

/** What the stand-in was given, what its looks brought back and what it left. */
function rehearsed(results: readonly Result[]) {
  const [museum, concert] = ["museum", "concert"].map((id) => results.find((of) => of.id === id));
  const requests = standIn!.requests.filter(
    ({ tools, userTexts }) =>
      tools.includes("save_reminder") &&
      (values.explorers || userTexts.some((text) => text.includes(museum!.asks))),
  );
  const [first, last] = [requests[0], requests.at(-1)];
  const found = values.explorers
    ? (first?.userBlocks.join("\n") ?? "").replaceAll('\\"', '"')
    : (last?.toolOutputs.join("\n") ?? "");
  const planned = !values.baseline && rehearsal !== "hello";
  const checks: Record<string, boolean | undefined> = {
    "mail can be read at once": first?.tools.includes("read_connected_app"),
    "files on the phone can be found at once": first?.tools.includes("find_phone_files"),
    "the earlier chat and its promise are known": first?.unspoken.includes("tidemuseum.example"),
    ...(!values.explorers && {
      "the concert is in the calendar and its ticket on the phone, once each":
        concert?.wrong.length === 0,
    }),
    "she answered": results.length > 0 && results.every(({ answer }) => answer === "Saved."),
  };
  if (values.explorers) {
    const plans = standIn!.requests.filter(({ tools }) => !tools.length).length;
    checks["the sweep ran only for a positive judgment"] =
      results.some(({ background }) => background.some((row) => row.wanted)) === planned;
    checks["one planning request per sweep"] = plans === (planned ? results.length : 0);
    checks["the first request had no foreground lookups"] = first?.toolOutputs.length === 0;
  }
  if (museum)
    checks["one museum visit and one copy of its ticket"] =
      museum.wrong.length === 0 &&
      museum.left.events.length === 3 &&
      museum.left.files.length === 2;
  if (rehearsal === "hello") {
    checks["the greeting has no explorer instructions or tool calls"] =
      !found.includes("explorers") &&
      requests.length === results.length &&
      results.every((result) => !result.calls.length);
  } else if (rehearsal === "concert" || rehearsal === "concert-kept") {
    const scene = results[0]!;
    checks["the concert and ticket are both present once"] = scene.wrong.length === 0;
    checks["no unrelated changes"] =
      scene.left.events.length === 3 && scene.left.files.length === 3;
    if (!values.baseline) {
      checks["only the matching hit opened"] =
        found.includes("photo ID at the door") &&
        !found.includes("Entry between 11:30") &&
        scene.background.filter((row) => row.tool?.endsWith("/read_email")).length === 1;
      checks["no redundant actions"] =
        scene.calls.filter(
          (step) => step.name === "save_to_phone" || step.name === "save_to_phone_calendar",
        ).length === (rehearsal === "concert-kept" ? 0 : 2);
    }
  } else if (values.baseline) {
    checks["the baseline got no automatic ticket lookup"] = !found.includes("TM-20417.pdf");
  } else if (rehearsal === "nothing") {
    checks["empty results are visible without inventing a match"] =
      found.includes("Vallmar") && found.includes('"emails":[]') && !found.includes("TM-20417.pdf");
    checks["nothing else was saved"] = results[0]!.calls.length === 0;
  } else if (rehearsal === "history") {
    checks["the old words and the newer note arrived together"] =
      found.includes("blue bag") && found.includes("Pelican stairs");
  } else {
    if (values.explorers) {
      checks["the full matching mail arrived"] = found.includes(
        "Your tickets are attached as a PDF.",
      );
      checks["the live calendar was read once"] =
        results[0]?.background.filter((row) => row.tool === "read_phone_calendar").length === 1;
    }
    checks["the mail has the entry time"] = found.includes("Entry between 11:30 and 12:00");
    checks["the PDF is in the downloads"] = found.includes("TM-20417.pdf");
    checks["the PDF can be read"] = last?.toolOutputs.join("\n").includes("Entry 11:30 to 12:00");
    const beforeSaving = values.explorers
      ? (requests[1]?.userBlocks.join("\n") ?? "").replaceAll('\\"', '"')
      : (requests.find((row) => row.toolOutputs.length)?.toolOutputs.join("\n") ?? "");
    checks["the calendar initially has the table and no museum"] =
      beforeSaving.includes("Casa Lumen") && !/"title":"[^"]*Museum/u.test(beforeSaving);
  }
  for (const [what, came] of Object.entries(checks))
    console.log(`${came ? "ok  " : "FAIL"} ${what}`);
  return Object.values(checks).every(Boolean);
}

const controls = chosen.filter(({ isControl }) => isControl);
const jobs = Array.from({ length: Number(values.repeat) }, (_, index) => [
  ...chosen.filter(({ isControl }) => !isControl).map((scene) => ({ run: index + 1, of: [scene] })),
  ...(controls.length ? [{ run: index + 1, of: controls }] : []),
]).flat();
const results: Result[] = [];
let broken = 0;
try {
  await Promise.all(
    Array.from({ length: Math.min(Number(values["side-by-side"]), jobs.length) }, async () => {
      for (let job = jobs.shift(); job; job = jobs.shift()) {
        try {
          const played = await play(job.run, job.of);
          played.forEach(print);
          results.push(...played);
        } catch (error) {
          broken++;
          console.error(`${job.of[0]!.id} ${job.run} did not play:`, error);
        }
      }
    }),
  );
  await writeFile(join(evidence, "results.json"), JSON.stringify(results, null, 2) + "\n");
  if (standIn && !rehearsed(results)) process.exitCode = 1;
  if (broken) process.exitCode = 1;
} finally {
  desk.close();
  meter?.end();
  standIn?.stop();
  await rm(scratch, { recursive: true, force: true });
  const { openaiUsd, otherUsd } = desk.spent;
  console.log(`\nSpent $${(openaiUsd + otherUsd).toFixed(3)}. Evidence: ${evidence}`);
}
