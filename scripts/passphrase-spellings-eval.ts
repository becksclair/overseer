/**
 * Has the real model write the spellings of invented passphrases, and counts which transcripts then
 * open the phone line that should not, and which do not that should. It also prints every spelling
 * that the model wrote, since a wrong one can be missing from the set. The requests go out from
 * behind the wall of `lab-wall.ts`, and `--limit` dollars, 0.10 unless given, is the most they cost.
 * It places no call. Run it after any change to the speller.
 *
 * Usage: OVERSEER_VOICE_PURPOSE=... bun scripts/passphrase-spellings-eval.ts
 *        [--group tuning|held|fresh] [--runs 1] [--limit 0.10]
 */
import { mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { passphraseFinder, usableSpellings } from "../apps/control/src/passphrase-spellings.ts";
import { createPassphraseSpeller } from "../packages/provider-openai/src/index.ts";
import { spendDesk, type SpendDesk } from "./lab-spend-gate.ts";
import { spawnWalled, WALLED_PROJECT } from "./lab-wall.ts";
import { PASSPHRASE_CASES, type PassphraseCase } from "./passphrase-spellings-set.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { meterCalls } from "./voice-spend.ts";

const AT_ONCE = 8;
/** What stands around the passphrase when somebody says it. */
const said = (words: string, language: PassphraseCase["language"]) =>
  language === "en" ? `Hi, it's me. It's ${words}, thanks.` : `Hola, soy yo. Es ${words}, gracias.`;

async function inside(group: string | undefined, runs: number) {
  if (process.cwd() !== WALLED_PROJECT || !process.env.OVERSEER_LAB_SPEND_URL)
    throw new Error("Requires the lab wall and spend gate");
  const write = createPassphraseSpeller({ apiKey: process.env.OPENAI_API_KEY! });
  const chosen = PASSPHRASE_CASES.filter((each) => !group || each.group === group);

  const oneRun = async (run: number) => {
    const count = { opened: 0, other: 0, missed: 0, same: 0, withoutAnswer: 0, before: 0 };
    const judge = async ({ passphrase, language, same, other }: PassphraseCase) => {
      const lines: string[] = [];
      const answer = await write(passphrase).catch((error: unknown) => {
        count.withoutAnswer++;
        lines.push(`  NO ANSWER ${String(error)}`);
        return [];
      });
      const usable = usableSpellings(passphrase, answer);
      const find = passphraseFinder(passphrase, usable);
      const findBefore = passphraseFinder(passphrase);
      for (const words of same) {
        count.same++;
        if (findBefore(said(words, language)).length) count.before++;
        if (find(said(words, language)).length) continue;
        count.missed++;
        lines.push(`  MISSED ${words}`);
      }
      for (const words of other) {
        count.other++;
        if (!find(said(words, language)).length) continue;
        count.opened++;
        lines.push(`  OPENED ${words}`);
      }
      for (const { part, spellings } of usable) lines.push(`  ${part} = ${spellings.join(" | ")}`);
      return [passphrase, ...lines].join("\n");
    };
    const waiting = [...chosen];
    const told: string[] = [];
    await Promise.all(
      Array.from({ length: AT_ONCE }, async () => {
        for (let next = waiting.shift(); next; next = waiting.shift()) told.push(await judge(next));
      }),
    );
    return [
      ...told,
      `Run ${run}, ${chosen.length} passphrases: opened for ${count.opened} of ${count.other} other phrases; missed ${count.missed} of ${count.same} spellings, ${count.same - count.before} without the model; ${count.withoutAnswer} without an answer`,
    ].join("\n");
  };
  const all = await Promise.all(Array.from({ length: runs }, (_, run) => oneRun(run + 1)));
  console.log(all.join("\n\n"));
}

async function outside(limitUsd: number) {
  const apiKey = projectOpenAiKey({ usd: limitUsd });
  if (!apiKey) throw new Error("No OpenAI key");
  const root = await mkdtemp(join(tmpdir(), "passphrase-spellings-"));
  const home = join(root, "lab");
  await mkdir(home);
  const result = join(root, "result.log");
  const output = await open(result, "w", 0o600);
  const meter = meterCalls({ limitUsd });
  const spentAndHeld = () => {
    const held = desk.held();
    return desk.spent.openaiUsd + desk.spent.otherUsd + held.openaiUsd + held.otherUsd;
  };
  const desk: SpendDesk = spendDesk({
    left: () => meter.left(),
    alone: meter.alone,
    changed: () => meter.add("openai", spentAndHeld() - meter.usd),
    refused: (why) => console.error(why),
  });
  try {
    const child = await spawnWalled({
      // The wall passes no purpose on, and without one `no-key.ts` takes the key away inside.
      // prettier-ignore
      command: [
        "/usr/bin/env", `OVERSEER_VOICE_PURPOSE=${process.env.OVERSEER_VOICE_PURPOSE}`,
        "bun", "--no-env-file", "--preload", join(import.meta.dir, "lab-spend-gate.ts"),
        import.meta.path, "--inside", ...process.argv.slice(2),
      ],
      home,
      calls: [desk.port],
      serves: [],
      output: output.fd,
      env: { OPENAI_API_KEY: apiKey, OVERSEER_LAB_SPEND_URL: desk.url },
    });
    process.exitCode = await child.exited;
    console.log(await readFile(result, "utf8"));
    console.log(`Cost: $${desk.spent.openaiUsd.toFixed(4)}`);
  } finally {
    desk.close();
    await output.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      inside: { type: "boolean" },
      group: { type: "string" },
      runs: { type: "string", default: "1" },
      limit: { type: "string", default: "0.10" },
    },
  });
  const limitUsd = Number(values.limit);
  const runs = Number(values.runs);
  if (!(limitUsd > 0) || !(runs >= 1)) throw new Error("--limit and --runs take a positive number");
  if (values.inside) await inside(values.group, runs);
  else await outside(limitUsd);
}
