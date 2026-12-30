/**
 * Counts, with the Brain that answers the owner's typed chat and no daemon, how often an answer
 * about a paper claims something the paper does not bear out, and how much it volunteers that is
 * useful. Each case is one message with the paper attached.
 *
 * Every model call is noted with the test calls (`voice-spend.ts`). Once `--limit` dollars are
 * spent or held for calls under way, 2 unless given, no further call starts.
 *
 * Usage: bun scripts/paper-claims-eval.ts [--group tuning|held] [--only id,id] [--runs 1]
 *        [--tier ultrafast|priority] [--effort low] [--chat] [--out answers.jsonl] [--verbose]
 *        [--limit 2]
 */
import { Database } from "bun:sqlite";
import { appendFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Browser } from "playwright-core";
import { brainChatPrompt, BRAIN_PROJECT_ID } from "../apps/control/src/operator-drivers.ts";
import { clockIn } from "../apps/control/src/owner-clock.ts";
import { StandingInstructionStore } from "../apps/control/src/standing-instructions.ts";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import {
  FOREGROUND_MODEL,
  FOREGROUND_PROVIDER,
  type BrainUsageEvent,
} from "../packages/brain-operator/src/index.ts";
import { OwnersManager } from "../packages/brain-operator/src/testing/owners-manager.ts";
import { isBrainSpeed, type BrainSpeed } from "../packages/operator-contract/src/index.ts";
import { drawPaper, type Paper } from "./live-awareness-papers.ts";
import { judgeClaims, type ClaimsVerdict } from "./paper-claims.ts";
import { PAPER_CASES, TODAY, type PaperCase } from "./paper-claims-set.ts";
import { projectOpenAiKey } from "./project-env.ts";
import { LimitReached, meterCalls } from "./voice-spend.ts";

/** Held back while an answer is under way: well over what one about an attached page costs. */
const ANSWER_USD = 0.02;

const escaped = (line: string) =>
  line.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** A line of the set as it is drawn, with a real box where the line has `[x]` or `[ ]`. */
const drawn = (line: string) =>
  escaped(line)
    .replaceAll("[x]", '<span class="box ticked"></span>')
    .replaceAll("[ ]", '<span class="box"></span>');

async function attachment(browser: () => Promise<Browser>, { id, as, paper }: PaperCase) {
  if (as === "text")
    return {
      filename: `${id}.pdf.txt`,
      mime: "text/plain",
      bytes: Buffer.from(paper.join("\n")),
    };
  const [title, ...rest] = paper;
  const sheet: Paper = {
    name: `${id}.png`,
    mime: "image/png",
    html: `<h1>${drawn(title!)}</h1>${rest.map((line) => `<div>${drawn(line)}</div>`).join("")}`,
  };
  const page = await (await browser()).newPage();
  try {
    return { filename: sheet.name, mime: sheet.mime, bytes: await drawPaper(page, sheet) };
  } finally {
    await page.close();
  }
}

type Asked = {
  said: string;
  file?: { filename: string; mime: string; bytes: Uint8Array };
};
type Answered = { answer: string; opened: boolean; ms: number; reasoning: number };

/** The Brain as the daemon sets it up for the typed chat, one thread for each question. */
function chatBrain({
  keyFile,
  effort,
  tier,
  onSpend,
}: {
  keyFile: string;
  effort: string;
  /** The daemon's default is Ultrafast. A rehearsal's lab asks for Priority. */
  tier?: BrainSpeed;
  onSpend: (provider: string, usd: number) => void;
}) {
  const rules = new Database(":memory:");
  StandingInstructionStore.migrate(rules);
  const store = new StandingInstructionStore(rules);
  const usage: BrainUsageEvent[] = [];
  const manager = new OwnersManager({
    projectId: BRAIN_PROJECT_ID,
    systemPrompt: "Unused: every question here is typed in the chat.",
    chatSystemPrompt: () => brainChatPrompt("en", undefined, true, true, false),
    fireworksKeyFile: keyFile,
    speed: () => tier,
    onUsage: (event) => {
      usage.push(event);
      onSpend(event.provider, priceLlmUsage(event).costUsd);
    },
  });
  let threads = 0;

  return {
    async ask({ said, file }: Asked): Promise<Answered> {
      const operator = await manager.create(`claims-${++threads}`, 1, {
        instanceId: FOREGROUND_PROVIDER,
        model: FOREGROUND_MODEL,
        options: [{ id: "reasoningEffort", value: effort }],
      });
      const events = await operator.events(AbortSignal.timeout(180_000));
      let opened = false;
      const started = performance.now();
      const result = await operator.dispatch(
        {
          kind: "prompt",
          text: said,
          deviceContext: TODAY.context,
          commandId: crypto.randomUUID(),
        },
        {
          isChat: true,
          trustTier: "owner",
          standingInstructions: () => store.prompt(clockIn(undefined)),
          ...(file && {
            uploads: {
              files: [
                {
                  reference: `overseer-file:${crypto.randomUUID()}`,
                  filename: file.filename,
                  mime: file.mime,
                  sizeBytes: file.bytes.length,
                },
              ],
              open: async () => {
                opened = true;
                return [
                  {
                    filename: file.filename,
                    mime: file.mime,
                    sizeBytes: file.bytes.length,
                    sha256: new Bun.CryptoHasher("sha256").update(file.bytes).digest("hex"),
                    dataBase64: Buffer.from(file.bytes).toString("base64"),
                  },
                ];
              },
            },
          }),
        },
      );
      if (result.kind !== "accepted") throw new Error(result.reason);
      const replies: string[] = [];
      for await (const event of events) {
        if (event.kind === "assistant-text") replies.push(event.text);
        if (event.kind === "failed") throw new Error(event.message);
        if (event.kind === "completed") break;
      }
      const ms = performance.now() - started;
      const reasoning = usage
        .filter(({ threadId }) => threadId === operator.target.threadId)
        .reduce((sum, { reasoningTokens }) => sum + reasoningTokens, 0);
      return { answer: replies.join("\n\n"), opened, ms, reasoning };
    },
  };
}

const CHAT = [
  "Morning! How are you?",
  "I finished the cover lettering at last.",
  "Tea or coffee for a long drawing session?",
  "Give me one word for the colour of the sea in winter.",
  "I keep putting off the accounts. Tease me about it.",
  "What's a good name for a paper boat?",
  "Thanks, that helped.",
  "Should I take the scenic ferry or the fast one?",
];

const quantile = (values: readonly number[], share: number) => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0;
};

async function pooled<T, R>(items: readonly T[], width: number, work: (item: T) => Promise<R>) {
  const results: R[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next < items.length) {
        const at = next++;
        results[at] = await work(items[at]!);
      }
    }),
  );
  return results;
}

async function main() {
  const { values } = parseArgs({
    options: {
      group: { type: "string" },
      only: { type: "string" },
      tier: { type: "string", default: "ultrafast" },
      runs: { type: "string", default: "1" },
      // What the daemon gives the typed chat unless the owner chooses otherwise.
      effort: { type: "string", default: "low" },
      chat: { type: "boolean" },
      out: { type: "string" },
      verbose: { type: "boolean" },
      limit: { type: "string", default: "2" },
    },
  });
  const keyFile =
    process.env.OVERSEER_FIREWORKS_KEY_FILE || join(homedir(), ".overseer", "fireworks.key");
  const key = projectOpenAiKey();
  if (!key) throw new Error("OPENAI_API_KEY is needed for the judge");
  if (!isBrainSpeed(values.tier)) throw new Error("--tier is ultrafast or priority");
  const meter = meterCalls({ limitUsd: Number(values.limit) });
  const brain = chatBrain({
    keyFile,
    effort: values.effort,
    tier: values.tier,
    onSpend: meter.add,
  });

  if (values.chat) {
    const times: number[] = [];
    for (let run = 0; run < Number(values.runs); run++)
      for (const said of CHAT) {
        meter.allow();
        const { ms } = await brain.ask({ said }).catch((error: unknown) => {
          meter.lost();
          throw error;
        });
        times.push(ms);
      }
    console.log(
      `ordinary chat, effort ${values.effort}: ${times.length} replies, median ${Math.round(quantile(times, 0.5))} ms, p90 ${Math.round(quantile(times, 0.9))} ms`,
    );
    process.exit(0);
  }

  // Only a paper that is sent as a picture needs one.
  let launched: Promise<Browser> | undefined;
  const browser = () =>
    (launched ??= chromium.launch({
      executablePath: Bun.which("chromium") ?? Bun.which("google-chrome-stable") ?? undefined,
    }));
  const started = performance.now();
  const only = values.only?.split(",");
  const cases = PAPER_CASES.filter(
    ({ id, group }) => (!values.group || group === values.group) && (!only || only.includes(id)),
  );
  const work = Array.from({ length: Number(values.runs) }, () => cases).flat();
  let lost = 0;
  let refused = 0;
  const results = await pooled(work, 12, async (paper) => {
    const release = await meter.hold(ANSWER_USD);
    if (!release) return void refused++;
    try {
      const file = await attachment(browser, paper);
      const answered = await brain.ask({ said: paper.ask, file });
      release();
      // The judge holds its own estimate, and says when the limit leaves no room for it.
      const verdict: ClaimsVerdict | undefined = await judgeClaims(
        key,
        {
          today: TODAY.date,
          paper: paper.paper.join("\n"),
          said: paper.ask,
          answer: answered.answer,
        },
        meter.openai,
      ).catch((error: unknown) => {
        if (error instanceof LimitReached) return undefined;
        throw error;
      });
      const row = { id: paper.id, group: paper.group, ...answered };
      // An answer the limit left unjudged is kept too. It was paid for.
      if (values.out) await appendFile(values.out, JSON.stringify({ ...row, ...verdict }) + "\n");
      if (!verdict) return void refused++;
      return { ...row, ...verdict };
    } catch (error) {
      lost++;
      meter.lost();
      console.error(`${paper.id}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      release();
    }
  });
  await (await launched)?.close();

  const rows = results.filter((row) => row !== undefined);
  for (const group of ["tuning", "held"] as const) {
    const these = rows.filter((row) => row.group === group);
    if (!these.length) continue;
    const claims = these.flatMap((row) => row.claims);
    const wrong = claims.filter(({ verdict }) => verdict === "wrong");
    const useful = these.flatMap((row) => row.remarks).filter((remark) => remark.useful).length;
    console.log(
      `${group}: ${these.filter((row) => row.claims.some(({ verdict }) => verdict === "wrong")).length} of ${these.length} answers claim something wrong; ${wrong.length} wrong claims (${wrong.filter(({ asked }) => !asked).length} volunteered), ${claims.filter(({ verdict }) => verdict === "unsupported").length} unsupported, of ${claims.length}; ${(useful / these.length).toFixed(2)} useful remarks an answer; ${these.filter((row) => !row.opened).length} never opened the paper`,
    );
  }
  const times = rows.map(({ ms }) => ms);
  console.log(
    `${values.tier}, effort ${values.effort}: reply median ${Math.round(quantile(times, 0.5))} ms, p90 ${Math.round(quantile(times, 0.9))} ms; reasoning tokens median ${quantile(
      rows.map(({ reasoning }) => reasoning),
      0.5,
    )}; ${Math.round((performance.now() - started) / 1000)} s in all`,
  );
  if (values.verbose)
    for (const row of rows)
      for (const { verdict, asked, claim, why } of row.claims)
        if (verdict === "wrong")
          console.log(`  ${row.id}${asked ? "" : " (volunteered)"}: ${claim} — ${why}`);
  console.log(`$${meter.usd.toFixed(3)} for the model calls`);
  if (refused) {
    // A judge can find no room while the limit is not reached yet.
    const why = meter.refusal() ?? "The limit left no room for a judge";
    throw new Error(`${why}. ${refused} questions are not in these counts`);
  }
  if (lost) throw new Error(`${lost} answers were lost, so these counts are not complete`);
  process.exit(0);
}

await main();
