/**
 * Which model should be the eyes of the voice assistant? Times and scores vision models on real
 * kitchen frames: single-frame descriptions, single-frame questions and 8-frame questions.
 *
 *   bun run spikes/camera-vision-models.ts --live [--run name] [--configs a,b] [--reps n]
 *   bun run spikes/camera-vision-models.ts --review <run>    (answers to grade by hand)
 *   bun run spikes/camera-vision-models.ts --report <run...>
 *
 * Footage, the answer key, extracted frames, answers and grades stay under
 * `~/.local/share/overseer-camera-eval/probe`. Nothing there belongs in the repository.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createChatVision,
  createResponsesVision,
  type CameraFrame,
  type VisionClient,
  type VisionDetail,
  type VisionReply,
} from "../packages/camera-vision/src/index.ts";
import { EVAL_DATA, SpendLedger } from "../scripts/camera-eval/spend.ts";

const PROBE = join(EVAL_DATA, "probe");
const FOOTAGE = join(EVAL_DATA, "footage", "probe-P01_01.mp4");

type Provider = "openai" | "fireworks" | "google";
const KEY_ENV: Record<Provider, string> = {
  openai: "OPENAI_API_KEY",
  fireworks: "FIREWORKS_API_KEY",
  google: "GOOGLE_API_KEY",
};
const BASE_URL: Partial<Record<Provider, string>> = {
  fireworks: "https://api.fireworks.ai/inference/v1",
  google: "https://generativelanguage.googleapis.com/v1beta/openai",
};

interface ProbeConfig {
  id: string;
  provider: Provider;
  model: string;
  width: 640 | 1280;
  detail?: VisionDetail;
  effort: string;
}

const luna = { provider: "openai", model: "gpt-6-luna" } as const;
const terra = { provider: "openai", model: "gpt-6.1-terra" } as const;
const deepseek = {
  provider: "fireworks",
  model: "accounts/fireworks/models/deepseek-v4p1-flash-1214",
} as const;
const ultrafast = {
  provider: "fireworks",
  model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
} as const;
const flashLite = { provider: "google", model: "gemini-3.5-flash-lite" } as const;
const hydrogen = { provider: "google", model: "gemini-4-hydrogen" } as const;
const inkling = {
  provider: "fireworks",
  model: "accounts/fireworks/models/inkling-2-mini",
} as const;
const minimax = {
  provider: "fireworks",
  model: "accounts/fireworks/models/minimax-m3p1-flash",
} as const;

/** Each model starts at its base and changes one thing at a time. */
const CONFIGS: readonly ProbeConfig[] = [
  { id: "luna-640-high-none", ...luna, width: 640, detail: "high", effort: "none" },
  { id: "luna-640-low-none", ...luna, width: 640, detail: "low", effort: "none" },
  { id: "luna-1280-high-none", ...luna, width: 1280, detail: "high", effort: "none" },
  { id: "luna-640-high-low", ...luna, width: 640, detail: "high", effort: "low" },
  { id: "terra-640-high-none", ...terra, width: 640, detail: "high", effort: "none" },
  { id: "terra-640-low-none", ...terra, width: 640, detail: "low", effort: "none" },
  { id: "terra-1280-high-none", ...terra, width: 1280, detail: "high", effort: "none" },
  { id: "terra-640-high-low", ...terra, width: 640, detail: "high", effort: "low" },
  // Fireworks accepts `detail` without changing the token count, so it is not varied there.
  { id: "ds-640-none", ...deepseek, width: 640, effort: "none" },
  { id: "ds-1280-none", ...deepseek, width: 1280, effort: "none" },
  { id: "ds-640-low", ...deepseek, width: 640, effort: "low" },
  { id: "dsuf-640-none", ...ultrafast, width: 640, effort: "none" },
  { id: "dsuf-1280-none", ...ultrafast, width: 1280, effort: "none" },
  { id: "gemlite-640-minimal", ...flashLite, width: 640, effort: "minimal" },
  { id: "gemlite-1280-minimal", ...flashLite, width: 1280, effort: "minimal" },
  { id: "gemlite-640-low", ...flashLite, width: 640, effort: "low" },
  // `low` is the least thinking Gemini 4 Hydrogen offers; `minimal` is refused with HTTP 400.
  { id: "hydrogen-640-low", ...hydrogen, width: 640, effort: "low" },
  { id: "inkling-640-none", ...inkling, width: 640, effort: "none" },
  { id: "minimax-640-none", ...minimax, width: 640, effort: "none" },
];

interface Check {
  accept: readonly string[];
  reject: readonly string[];
}

interface Key {
  descriptions: Array<{ id: string; frame: number; gist: string; must: string[] }>;
  questions: Array<
    Check & { id: string; kind: string; frame: number; text: string; answer: string }
  >;
  sequences: Array<Check & { id: string; frames: number[]; text: string; answer: string }>;
}

type Purpose = "description" | "question" | "sequence";
const PURPOSES: readonly Purpose[] = ["description", "question", "sequence"];

interface Item extends Check {
  id: string;
  purpose: Purpose;
  kind: string;
  frames: readonly number[];
  context: string;
  expected: string;
}

interface Row {
  config: string;
  purpose: Purpose;
  item: string;
  rep: number;
  warmup: boolean;
  reply: VisionReply;
}

const INSTRUCTIONS = {
  describe:
    "You are the eyes of a voice assistant watching a kitchen. Describe what is happening in this frame in one or two short sentences: the main action, the objects involved and where they are. Say only what is visible.",
  examine:
    "You are the eyes of a voice assistant watching a kitchen. Answer the question in the context block from the frames, in one short sentence. If what is asked about is not visible in any frame, say that you do not see it. Do not guess.",
};

function passes(check: Check, text: string): boolean {
  const has = (pattern: string) => new RegExp(pattern, "iu").test(text);
  return check.accept.every(has) && !check.reject.some(has);
}

export function percentile(values: readonly number[], fraction: number): number | null {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)]!;
}

function loadItems(): Item[] {
  const key = JSON.parse(readFileSync(join(PROBE, "key.json"), "utf8")) as Key;
  return [
    ...key.descriptions.map((entry): Item => ({
      id: entry.id,
      purpose: "description",
      kind: "description",
      frames: [entry.frame],
      context: "",
      expected: entry.gist,
      accept: entry.must,
      reject: [],
    })),
    ...key.questions.map(({ id, kind, frame, text, answer, accept, reject }): Item => ({
      id,
      kind,
      accept,
      reject,
      purpose: "question",
      frames: [frame],
      context: `Question: ${text}`,
      expected: answer,
    })),
    ...key.sequences.map(({ id, frames, text, answer, accept, reject }): Item => ({
      id,
      frames,
      accept,
      reject,
      purpose: "sequence",
      kind: "sequence",
      context: `Question: ${text}`,
      expected: answer,
    })),
  ];
}

/** Cuts the frame from the clip the first time it is needed. */
export function frameAt(seconds: number, width: 640 | 1280): CameraFrame {
  const name = `t${String(seconds).padStart(3, "0")}`;
  const dir = join(PROBE, String(width));
  const path = join(dir, `${name}.jpg`);
  if (!existsSync(path)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const cut = Bun.spawnSync([
      "ffmpeg",
      "-v",
      "error",
      "-ss",
      String(seconds),
      "-i",
      FOOTAGE,
      "-frames:v",
      "1",
      "-vf",
      `scale=${width}:-2`,
      "-q:v",
      "3",
      path,
    ]);
    if (cut.exitCode !== 0) throw new Error(`ffmpeg could not cut the frame at ${seconds} s`);
  }
  return {
    id: name,
    atMs: seconds * 1000,
    mime: "image/jpeg",
    bytes: readFileSync(path),
    width,
    height: (width * 9) / 16,
  };
}

function clientFor(config: ProbeConfig, apiKey: string): VisionClient {
  const shared = {
    apiKey,
    model: config.model,
    timeoutMs: 30_000,
    reasoningEffort: config.effort,
  };
  return config.provider === "openai"
    ? createResponsesVision({ ...shared, detail: config.detail ?? "auto" })
    : createChatVision({ ...shared, baseUrl: BASE_URL[config.provider]!, detail: config.detail });
}

const runPath = (run: string) => join(PROBE, "runs", `${run}.jsonl`);

function readRows(run: string): Row[] {
  return readFileSync(runPath(run), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Row);
}

/** A failed call may still have been billed, so it is entered as a generous estimate. */
const UNKNOWN_CALL_USD = 0.01;

async function live(run: string, configs: readonly ProbeConfig[], reps: number) {
  const missing = [...new Set(configs.map((config) => KEY_ENV[config.provider]))].filter(
    (name) => !process.env[name]?.trim(),
  );
  if (missing.length) {
    console.error(`Set ${missing.join(", ")} for the models in this run. Nothing was sent.`);
    process.exitCode = 1;
    return;
  }

  const items = loadItems();
  const ledger = new SpendLedger("probe", 3);
  const clients = new Map(
    configs.map((config) => [config.id, clientFor(config, process.env[KEY_ENV[config.provider]]!)]),
  );
  mkdirSync(join(PROBE, "runs"), { recursive: true, mode: 0o700 });
  let nonce = Date.now();

  for (const purpose of PURPOSES) {
    const own = items.filter((item) => item.purpose === purpose);
    // 8-frame questions are fewer, so they repeat until there are 12 timed requests.
    const repeats = Math.max(reps, Math.ceil(12 / own.length));
    const rounds = [
      { item: own[0]!, rep: 0, warmup: true },
      ...Array.from({ length: repeats }, (_, rep) =>
        own.map((item) => ({ item, rep, warmup: false })),
      ).flat(),
    ];
    ledger.assertRoom(purpose === "sequence" ? 0.8 : 0.2);
    const spent = new Map<string, { calls: number; usd: number; estimated: boolean }>();

    try {
      for (const [index, { item, rep, warmup }] of rounds.entries()) {
        // Rotate who goes first, so no config always follows the same neighbour.
        const order = configs.map((_, at) => configs[(at + index) % configs.length]!);
        for (const config of order) {
          const reply = await clients.get(config.id)!.look({
            purpose: purpose === "description" ? "describe" : "examine",
            // The number keeps a repeated request from being served out of the prompt cache.
            instructions: `Request ${nonce++}. ${purpose === "description" ? INSTRUCTIONS.describe : INSTRUCTIONS.examine}`,
            context: item.context,
            frames: item.frames.map((seconds) => frameAt(seconds, config.width)),
            maxOutputTokens: 600,
          });
          const row: Row = { config: config.id, purpose, item: item.id, rep, warmup, reply };
          appendFileSync(runPath(run), `${JSON.stringify(row)}\n`, { mode: 0o600 });

          const total = spent.get(config.id) ?? { calls: 0, usd: 0, estimated: false };
          const cost = reply.usage?.costUsd;
          total.calls++;
          total.usd += cost ?? UNKNOWN_CALL_USD;
          total.estimated ||= cost === undefined || cost === null;
          spent.set(config.id, total);
          if (!reply.ok) console.error(`${config.id} ${item.id}: ${reply.reason} ${reply.message}`);
        }
        console.log(`${purpose} ${index + 1}/${rounds.length}`);
      }
    } finally {
      for (const [id, { calls, usd, estimated }] of spent)
        ledger.record({
          run,
          model: `${id}:${purpose}`,
          calls,
          usd,
          ...(estimated && { estimated }),
        });
    }
  }
  console.log(`Lane spend $${ledger.totals().lane.toFixed(4)}`);
}

interface Grade {
  ok: boolean;
  falseSighting?: boolean;
  note?: string;
}

/** Hand grades by `item|answer text`, which override the pattern checks. */
function loadGrades(): Record<string, Grade> {
  const path = join(PROBE, "grades.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, Grade>) : {};
}

function grade(item: Item, reply: VisionReply, grades: Record<string, Grade>): Grade {
  if (!reply.ok) return { ok: false };
  const hand = grades[`${item.id}|${reply.text}`];
  if (hand) return hand;
  const ok = passes(item, reply.text);
  return { ok, falseSighting: item.kind === "absent" && !ok };
}

function review(run: string) {
  const items = new Map(loadItems().map((item) => [item.id, item]));
  const grades = loadGrades();
  const rows = readRows(run).filter((row) => !row.warmup);
  for (const item of items.values()) {
    console.log(`\n## ${item.id} expected: ${item.expected}`);
    const answers = new Map<string, string[]>();
    for (const row of rows.filter((entry) => entry.item === item.id)) {
      const text = row.reply.ok ? row.reply.text : `FAILED ${row.reply.reason}`;
      answers.set(text, [...(answers.get(text) ?? []), row.config]);
    }
    let index = 0;
    for (const [text, configs] of answers) {
      const verdict = passes(item, text) ? "+" : "-";
      const hand = grades[`${item.id}|${text}`];
      console.log(
        `${index++} [${verdict}${hand ? (hand.ok ? " hand+" : " hand-") : ""}] ${text.replaceAll("\n", " ")}  {${configs.join(",")}}`,
      );
    }
  }
}

const ms = (value: number | null) => (value === null ? "-" : String(value));
const total = (values: number[]) => values.reduce((sum, value) => sum + value, 0);
/** A description every 1.5 s. */
const DESCRIPTIONS_PER_MINUTE = 40;

/** Scores and costs, then latency, one row per config, as markdown. */
function report(runs: readonly string[]) {
  const items = new Map(loadItems().map((item) => [item.id, item]));
  const grades = loadGrades();
  const rows = runs.flatMap(readRows).filter((row) => !row.warmup);
  const measured = CONFIGS.flatMap((config) => {
    const own = rows.filter((row) => row.config === config.id);
    if (!own.length) return [];
    const purposes = PURPOSES.map((purpose) => {
      const asked = own.filter((row) => row.purpose === purpose);
      const answered = asked.flatMap((row) => (row.reply.ok ? [row.reply] : []));
      const verdicts = asked.map((row) => ({
        absent: items.get(row.item)!.kind === "absent",
        ...grade(items.get(row.item)!, row.reply, grades),
      }));
      const firsts = answered.flatMap((reply) => reply.firstTextMs ?? []);
      const done = answered.map((reply) => reply.latencyMs);
      return {
        score: asked.length ? `${verdicts.filter((v) => v.ok).length}/${asked.length}` : "-",
        right: verdicts.filter((v) => v.ok).length,
        asked: asked.length,
        placed: verdicts.filter((v) => v.falseSighting && v.absent).length,
        invented: verdicts.filter((v) => v.falseSighting && !v.absent).length,
        failed: asked.length - answered.length,
        latency: `${ms(percentile(firsts, 0.5))} / ${ms(percentile(firsts, 0.95))} → ${ms(percentile(done, 0.5))} / ${ms(percentile(done, 0.95))}`,
        cost: answered.length
          ? answered.reduce((sum, reply) => sum + (reply.usage.costUsd ?? Number.NaN), 0) /
            answered.length
          : Number.NaN,
      };
    });
    return [{ id: config.id, purposes }];
  });

  console.log(
    "| Config | Describe | Question | 8 frames | Total | Onion/phone placed | Other inventions | Failed | $/description | $/question | $/8-frame question | $/min described (est.) |",
  );
  console.log("| --- | -: | -: | -: | -: | -: | -: | -: | -: | -: | -: | -: |");
  for (const { id, purposes } of measured) {
    const [description, question, sequence] = purposes;
    console.log(
      `| ${id} | ${description!.score} | ${question!.score} | ${sequence!.score} | ${total(purposes.map((p) => p.right))}/${total(purposes.map((p) => p.asked))} | ${total(purposes.map((p) => p.placed))} | ${total(purposes.map((p) => p.invented))} | ${total(purposes.map((p) => p.failed))} | ${description!.cost.toFixed(5)} | ${question!.cost.toFixed(5)} | ${sequence!.cost.toFixed(5)} | ${(description!.cost * DESCRIPTIONS_PER_MINUTE).toFixed(4)} |`,
    );
  }
  console.log(
    "\n| Config | Describe: first p50 / p95 → done p50 / p95 (ms) | Question (ms) | 8 frames (ms) |",
  );
  console.log("| --- | ---: | ---: | ---: |");
  for (const { id, purposes } of measured)
    console.log(`| ${id} | ${purposes.map((p) => p.latency).join(" | ")} |`);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const option = (name: string) => {
    const at = argv.indexOf(name);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  if (argv[0] === "--review" && argv[1]) review(argv[1]);
  else if (argv[0] === "--report" && argv[1]) report(argv.slice(1));
  else if (argv.includes("--live")) {
    const wanted = option("--configs")?.split(",");
    // Ultrafast costs the most, so it runs only when named.
    const configs = CONFIGS.filter(({ id, model }) =>
      wanted ? wanted.includes(id) : model !== ultrafast.model,
    );
    if (!configs.length) throw new Error("No such config");
    await live(option("--run") ?? "models", configs, Number(option("--reps") ?? 1));
  } else {
    console.error(
      "This spends money. Usage: bun run spikes/camera-vision-models.ts --live [--run name] [--configs a,b] [--reps n], or --review <run>, or --report <run...>",
    );
    process.exitCode = 1;
  }
}
