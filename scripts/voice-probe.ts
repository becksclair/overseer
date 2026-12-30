/**
 * Hears how she says something without paying for a second voice: one GPT-Live session with her
 * real phone instructions, and lines that were performed once and kept for the other side.
 *
 *   bun run voice:probe                                 15 fresh codes in English, about two minutes
 *   bun run voice:probe --persona marta-public --sessions 8 --seed 90210
 *   bun run voice:probe --spec <file.json>              { persona, brief, lines: [{ text, code?, says? }] }
 *   bun run voice:probe --list                          what has been counted on this wording
 *
 * The first session goes alone, and the others are not opened if it fails or gets a third of its
 * codes wrong. The same codes on the same wording are not paid for twice, unless given --again.
 *
 * Only the digits of a code are checked. Recognisers are poor at single letters, so listen for those.
 *
 * Nobody here reacts to her, so this only counts codes and lets somebody hear a phrasing. How she
 * handles a person needs a call between two voices. Exit code 1 means a code came out wrong, now or
 * when it was counted before.
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { callClock } from "../apps/control/src/call-clock.ts";
import {
  buildExternalPublicPhoneInstructions,
  loadSkyphoneSkills,
} from "../apps/control/src/phone-call-prompt.ts";
import { loadBundledPersonas, resolvePersonaVoice } from "../packages/personas/src/index.ts";

import {
  codesIn,
  createTranscriber,
  misread,
  RECOGNISERS,
} from "../packages/provider-openai/src/code-ear.ts";
import { LiveLine } from "./live-line.ts";
import { performed, spelled } from "./performed-lines.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { codeSet, type ProbeSpec } from "./spoken-code-set.ts";
import { paidExtras } from "./voice-selftest.ts";
import { liveUsd, noteCall } from "./voice-spend.ts";

const projectRoot = resolve(import.meta.dir, "..");
const defaultRecord = () => join(homedir(), ".overseer", "voice-probes.jsonl");

const probeLocale = (id: ProbeSpec["persona"]) =>
  id === "marta-public" ? ("es-ES" as const) : ("en" as const);
const PERSONAS = ["kate-public", "marta-public"] as const;

const filled = (field: unknown) => typeof field === "string" && field.trim().length > 0;

export function parseSpec(value: unknown): ProbeSpec {
  const { persona, brief, lines } = (value ?? {}) as Partial<ProbeSpec>;
  if (!PERSONAS.some((id) => id === persona))
    throw new Error(`A probe's persona is one of ${PERSONAS.join(", ")}`);
  if (!filled(brief)) throw new Error("A probe needs the brief she is given");
  if (
    !Array.isArray(lines) ||
    !lines.length ||
    lines.some(
      (line) =>
        !filled(line?.text) ||
        [line.code, line.says].some((code) => code !== undefined && !filled(code)),
    )
  )
    throw new Error("A probe's lines are [{ text, code?, says? }]");
  for (const code of lines.flatMap((line) => [line.code ?? [], line.says ?? []].flat()))
    if (!codesIn(spelled(code)).length)
      throw new Error(`A probe cannot check "${code}": it has too few digits in a row`);
  return { persona, brief, lines } as ProbeSpec;
}

/** Her longest pause inside a code was 1.1 s in 272 readings. */
const DONE_AFTER_MS = { codeSaid: 700, otherwise: 1_700 };
const SILENT_AFTER_MS = 7_000;
const LONGEST_TURN_MS = 25_000;
const AT_ONCE = 4;

const personas = loadBundledPersonas();
/** Her playbooks say how to read a code back, so a count without them is not about real calls. */
const skyphoneSkills = await loadSkyphoneSkills();
if (!skyphoneSkills.length) throw new Error("Her phone playbooks could not be loaded");

function sessionFor({ persona: id, brief }: ProbeSpec, now = new Date()) {
  const persona = personas.get(id)!;
  const locale = probeLocale(id);
  const { instructions } = buildExternalPublicPhoneInstructions({
    persona,
    phoneLine: { martaSurname: "Serrano", kateSurname: "Vance" },
    callDirection: "outbound",
    outboundBrief: brief,
    skyphoneSkills,
    allowOwnerEscalation: true,
    now,
  });
  return { locale, instructions, voice: resolvePersonaVoice(persona, "openai") };
}

export const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/** Changes with anything she is told about how to speak, and with how a code is written for her. */
export function wordingOf(persona: ProbeSpec["persona"], now = new Date()) {
  const { instructions, voice } = sessionFor(
    { persona, brief: "40066718, 5WB2203K7, RES-0014, +44 7700 900 338", lines: [] },
    now,
  );
  return digest([instructions.replaceAll(callClock(now), ""), voice]);
}

export type Reading = { says: string; said: string; heard: string[]; wrong: boolean };
type Counted = {
  wording: string;
  spec: string;
  persona: string;
  at: string;
  codes: number;
  wrong: number;
  evidence: string;
};

const readRecord = async (path: string): Promise<Counted[]> =>
  (await readFile(path, "utf8").catch(() => ""))
    .split("\n")
    .flatMap((row) => (row ? (JSON.parse(row) as Counted) : []));

/** Whether another session on this wording is worth opening. */
export const worthGoingOn = (readings: readonly Reading[]) =>
  readings.filter(({ wrong }) => wrong).length * 3 < Math.max(1, readings.length);

/** The audio is paid for by now, so a busy recogniser must not lose it. */
export async function persistently<T>(ask: () => Promise<T>, waitMs = 1_000): Promise<T> {
  for (let tries = 1; ; tries += 1)
    try {
      return await ask();
    } catch (error) {
      if (tries === 4) throw error;
      await Bun.sleep(waitMs * 2 ** tries * (0.5 + Math.random()));
    }
}

async function probe(spec: ProbeSpec, evidence: string, apiKey: string): Promise<Reading[]> {
  const extras = paidExtras();
  const { locale, ...session } = sessionFor(spec);
  const clips = await performed(spec.lines, { locale, apiKey, onUsage: extras.add });
  const note = noteCall({ line: "live", usd: liveUsd(1, 15 + 9 * spec.lines.length) });
  const line = await LiveLine.open(
    {
      ...session,
      opening:
        locale === "en"
          ? "The shop has just picked up. Wait for them to speak."
          : "La tienda acaba de descolgar. Espera a que hablen.",
    },
    apiKey,
  ).catch((error: unknown) => {
    note.settle({ usd: 0, seconds: 0, ...extras.spent });
    throw error;
  });
  const turns: { says?: string; said: string; clip: Buffer }[] = [];
  let seconds = 0;
  try {
    for (const [index, { says }] of spec.lines.entries()) {
      const from = line.clockMs;
      await line.play(clips[index]!);
      const asked = line.clockMs;
      await line.until(() => {
        const quiet = line.clockMs - Math.max(line.lastSpokeMs, asked);
        if (line.lastSpokeMs <= asked) return quiet > SILENT_AFTER_MS;
        const complete = says && !misread(spelled(says), line.said(from)).length;
        return quiet > (complete ? DONE_AFTER_MS.codeSaid : DONE_AFTER_MS.otherwise);
      }, LONGEST_TURN_MS);
      const to = line.clockMs;
      turns.push({ says, said: line.said(from, to), clip: line.voice(from, to) });
    }
  } finally {
    seconds = line.clockMs / 1_000;
    line.close();
    await mkdir(evidence, { recursive: true });
    await Bun.write(join(evidence, "call.wav"), line.recording());
    // What she said is still to be transcribed.
    note.soFar({ usd: liveUsd(1, seconds), seconds, ...extras.spent });
  }
  const transcribe = createTranscriber({ apiKey, onUsage: extras.add, timeoutMs: 20_000 });
  const readings = await Promise.all(
    turns.flatMap(({ says, said, clip }) =>
      says
        ? Promise.all(
            RECOGNISERS.map((model) => persistently(() => transcribe(model, clip, locale))),
          ).then((heard): Reading => ({
            says,
            said,
            heard,
            // Either recogniser can drop a digit itself.
            wrong: heard.every((text) => misread(spelled(says), text).length > 0),
          }))
        : [],
    ),
  );
  note.settle({ usd: liveUsd(1, seconds), seconds, ...extras.spent });
  await writeFile(
    join(evidence, "result.json"),
    `${JSON.stringify({ spec, seconds, ...extras.spent, turns: turns.map(({ says, said }) => ({ says, said })), readings }, null, 2)}\n`,
  );
  return readings;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      persona: { type: "string", default: "kate-public" },
      sessions: { type: "string", default: "1" },
      seed: { type: "string", default: "1" },
      spec: { type: "string" },
      again: { type: "boolean", default: false },
      list: { type: "boolean", default: false },
    },
  });
  const persona = PERSONAS.find((id) => id === values.persona);
  if (!persona) throw new Error(`--persona takes ${PERSONAS.join(" or ")}`);
  const [sessions, seed] = [Number(values.sessions), Number(values.seed)];
  if (!Number.isInteger(sessions) || sessions < 1 || !Number.isInteger(seed) || seed < 0)
    throw new Error("--sessions and --seed take whole numbers");
  const specs: ProbeSpec[] = values.spec
    ? [parseSpec(await Bun.file(values.spec).json())]
    : Array.from({ length: sessions }, (_, index) =>
        codeSet(probeLocale(persona), seed * 1_000 + index),
      );
  const path = defaultRecord();
  const wording = wordingOf(specs[0]!.persona);
  const known = (await readRecord(path)).filter((row) => row.wording === wording);
  const total = (rows: readonly Counted[]) =>
    `${rows.reduce((sum, { wrong }) => sum + wrong, 0)} wrong of ${rows.reduce((sum, { codes }) => sum + codes, 0)} codes`;
  if (known.length) console.log(`Already heard on this wording: ${total(known)}`);
  if (values.list) process.exit();

  const apiKey = projectOpenAiKey();
  if (!apiKey) throw new Error("OPENAI_API_KEY is needed");
  const root = join(
    projectRoot,
    ".overseer/voice-probe",
    `${new Date().toISOString().replace(/[:.]/gu, "-")}-${crypto.randomUUID().slice(0, 8)}`,
  );
  let failed = false;
  const todo = specs.filter((spec) => {
    const before = known.filter((row) => row.spec === digest(spec));
    if (!before.length || values.again) return true;
    console.log(`${total(before)} before, kept in ${before.map((row) => row.evidence).join(", ")}`);
    failed ||= before.some((row) => row.wrong > 0);
    return false;
  });
  const run = async (spec: ProbeSpec, index: number) => {
    const evidence = join(root, String(index + 1));
    const readings = await probe(spec, evidence, apiKey);
    const wrong = readings.filter((reading) => reading.wrong);
    for (const { says, said, heard } of wrong)
      console.log(
        `WRONG ${says}\n  she meant  ${said}\n  came out   ${heard.join("\n             ")}`,
      );
    console.log(`${wrong.length} wrong of ${readings.length} codes. Listen: ${evidence}/call.wav`);
    failed ||= wrong.length > 0;
    const counted: Counted = {
      wording,
      spec: digest(spec),
      persona: spec.persona,
      at: new Date().toISOString(),
      codes: readings.length,
      wrong: wrong.length,
      evidence,
    };
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await appendFile(path, `${JSON.stringify(counted)}\n`);
    return readings;
  };
  const [first, ...rest] = todo;
  if (first && !worthGoingOn(await run(first, 0)) && rest.length) {
    console.log(`The first session went badly, so the other ${rest.length} were not opened`);
    process.exit(1);
  }
  for (let from = 0; from < rest.length; from += AT_ONCE) {
    // The sessions beside one that failed are paid for too, so they are finished and counted first.
    const results = await Promise.allSettled(
      rest.slice(from, from + AT_ONCE).map((spec, index) => run(spec, 1 + from + index)),
    );
    const broken = results.find((result) => result.status === "rejected");
    if (broken) throw broken.reason;
  }
  process.exit(failed ? 1 : 0);
}
