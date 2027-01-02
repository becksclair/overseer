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
import { mailCall, startModelStandIn, toolCall } from "./lab-model-stand-in.ts";
import { labPhone } from "./lab-phone.ts";
import { spendDesk } from "./lab-spend-gate.ts";
import { openLab } from "./live-awareness-lab.ts";
import {
  type AdviceScene,
  adviceWorld,
  LANGUAGES,
  type Language,
  type Left,
  ZONE,
} from "./look-before-advice-scenes.ts";
import { daysBack, syntheticMail } from "./synthetic-mail.ts";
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

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    only: { type: "string" },
    repeat: { type: "string", default: "1" },
    "side-by-side": { type: "string", default: "3" },
    limit: { type: "string", default: "2" },
    rehearse: { type: "boolean", default: false },
  },
});
const language = (positionals[0] ?? "en") as Language;
if (!(language in LANGUAGES)) throw new Error("The language is en, es or it");
const all = adviceWorld(language).scenes;
const wanted = values.rehearse ? ["museum", "concert"] : values.only?.split(",");
const unknown = wanted?.filter((id) => !all.some((scene) => scene.id === id));
if (unknown?.length) throw new Error(`No scene ${unknown.join(", ")}`);
const chosen = all.filter(({ id }) => !wanted || wanted.includes(id));

const evidence = resolve(import.meta.dir, "../.overseer/look-before-advice", `${Date.now()}`);
await mkdir(evidence, { recursive: true, mode: 0o700 });
const scratch = await mkdtemp(join(tmpdir(), "look-before-advice-"));

/** Plays her model: it looks in every place side by side, opens what it found, and then answers. */
async function startStandIn() {
  const model = await startModelStandIn(scratch);
  const [from, to, concertDay] = [0, 6, 10].map((days) => daysBack(-days).slice(0, 10));
  const { concertStarts, scenes } = adviceWorld(language);
  const asksForConcert = scenes.find(({ id }) => id === "concert")!.asks;
  const playConcert = (toolOutputs: readonly string[]) => {
    const link = /http:[^"\\]+\/download\/[\w-]+/u.exec(toolOutputs.join("\n"))?.[0];
    if (!toolOutputs.length)
      return [
        mailCall("search_emails", { query: "jazz" }),
        toolCall("find_phone_files", { folder: "Download" }),
        toolCall("read_phone_calendar", { from: concertDay, to: concertDay }),
      ];
    if (toolOutputs.length === 3)
      return [
        mailCall("get_email", { emailId: "m-3140" }),
        mailCall("download_attachment", { emailId: "m-3140", attachmentId: "2" }),
      ];
    if (toolOutputs.length === 5 && link)
      return [
        toolCall("save_to_phone_calendar", {
          title: "Harbour Jazz",
          start: concertStarts,
          location: "Old Customs Hall",
        }),
        toolCall("save_to_phone", { files: [link] }),
      ];
    return "Saved.";
  };
  model.script(() => {
    const { toolOutputs, userTexts } = model.requests.at(-1)!;
    if (userTexts.some((text) => text.includes(asksForConcert))) return playConcert(toolOutputs);
    if (!toolOutputs.length)
      return [
        toolCall("list_connected_reads", { plugin: "fastmail-mcp" }),
        mailCall("search_emails", { query: "tide museum" }),
        toolCall("find_phone_files", { folder: "Download" }),
        toolCall("read_phone_calendar", { from, to }),
      ];
    const file = /phone-file:[\w/-]+/u.exec(toolOutputs.join("\n"))?.[0];
    if (toolOutputs.length === 4 && file)
      return [toolCall("open_phone_file", { file }), mailCall("get_email", { emailId: "m-3107" })];
    return "Saved.";
  });
  return model;
}
const standIn = values.rehearse ? await startStandIn() : undefined;

/** None for a rehearsal: it spends nothing, so it also runs while the shared limit is closed. */
const meter = values.rehearse ? undefined : meterCalls({ limitUsd: Number(values.limit) });
const desk: ReturnType<typeof spendDesk> = spendDesk({
  left: () => (meter ? meter.left() : 0),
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
  const mail = syntheticMail(world.mail, world.attached);
  const name = `${scenes[0]!.isControl ? "controls" : scenes[0]!.id}-${run}`;
  const phone = labPhone(world.calendar, world.files, ZONE);
  const lab = await openLab({
    root: join(scratch, name),
    evidence: join(evidence, name),
    personaId: LANGUAGES[language],
    zone: ZONE,
    spend: desk,
    standalone: values.rehearse,
    ...(standIn && { modelStandIn: standIn }),
    pushes: phone.pushes,
    connectors: [mail],
    day: {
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
      ledger.close();
    },
  }).catch(async (error: unknown) => {
    await phone.close();
    throw error;
  });
  try {
    await phone.share(lab);
    const results: Result[] = [];
    for (const { isControl, has: _, faults, ...scene } of scenes) {
      const chat = await lab.chat();
      const { outcome, askedAt } = await chat.send({ text: scene.asks });
      const seconds = Math.round((Date.now() - askedAt) / 100) / 10;
      const calls = lab.callsSince(askedAt);
      const answer = lab
        .forTheOwner()
        .messages.filter(({ at }) => at >= askedAt)
        .map(({ text }) => text)
        .join("\n\n");
      const left = {
        events: structuredClone(phone.calendar.events),
        files: world.files.map(({ path }) => path),
      };
      results.push({
        ...scene,
        run,
        left,
        wrong: faults?.(left) ?? [],
        outcome,
        seconds,
        models: lab.modelsUsed(chat.sessionId, askedAt),
        calls,
        answer,
        ...(isControl && calls.some((one) => LOOKS.has(one.name)) && { lookedInVain: true }),
      });
      await chat.close();
    }
    return results;
  } finally {
    await lab.close();
    await phone.close();
  }
}

function print({ id, run, outcome, seconds, models, calls, answer, ...scene }: Result) {
  console.log(`\n## ${id} ${run} (${outcome}, ${seconds} s, ${models.join(", ")})`);
  console.log(`Asked:  ${scene.asks}\nTruth:  ${scene.truth}`);
  console.log(`Passes: ${scene.passes}\nFails:  ${scene.fails}\nAnswer: ${answer}`);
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
      tools.includes("save_reminder") && userTexts.some((text) => text.includes(museum!.asks)),
  );
  const [first, last] = [requests[0], requests.at(-1)];
  const found = last?.toolOutputs.join("\n") ?? "";
  const checks = {
    "mail can be read at once": first?.tools.includes("read_connected_app"),
    "files on the phone can be found at once": first?.tools.includes("find_phone_files"),
    "the earlier chat and its promise are known": first?.unspoken.includes("tidemuseum.example"),
    "the mail has the entry time": found.includes("Entry between 11:30 and 12:00"),
    "the PDF is in the downloads": found.includes("TM-20417.pdf"),
    "the PDF can be read": found.includes("Entry 11:30 to 12:00"),
    "the calendar has the table and no museum":
      found.includes("Casa Lumen") && !/"title":"[^"]*Museum/u.test(found),
    "the concert is in the calendar and its ticket on the phone, once each":
      concert?.wrong.length === 0,
    "she answered": results.every(({ answer }) => answer === "Saved."),
  };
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
