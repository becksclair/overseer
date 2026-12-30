/**
 * Has the real models work on an invented screen, to see that a point they choose lands where they
 * looked. Each run draws small squares at random places on one picture, the size of a 4K display or
 * of a laptop's, and asks for a click on the red one. The page behind them then changes its colour,
 * which only a look at the next picture can tell. No desktop is reached, and the requests go out from
 * behind the wall of `lab-wall.ts`.
 *
 * Usage: OVERSEER_VOICE_PURPOSE=... OVERSEER_BRAIN_MODEL=claude-sonnet-5-6
 *        OVERSEER_ANTHROPIC_CREDENTIALS=<file> bun scripts/computer-models-eval.ts [--runs 1] [--chat]
 *
 *   --chat  ask in a chat that has `use_computer`, as from a phone, instead of a call at the computer
 *
 * A model of the ChatGPT plan takes OVERSEER_BRAIN_CREDENTIALS instead.
 */
import { createHash, randomInt } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { deflateSync } from "node:zlib";
import { bindDesktop } from "../apps/control/src/desktop-binding.ts";
import { fittedDesktop } from "../apps/control/src/desktop-fit.ts";
import type { MacOperation, SkyNative } from "../apps/control/src/sky-desktop-native.ts";
import { skyDesktop } from "../apps/control/src/sky-desktop.ts";
import { bindUseComputer, ComputerTurns } from "../apps/control/src/use-computer.ts";
import {
  ANTHROPIC_PROVIDER,
  BRAIN_PROVIDER,
  isClaudeBrainModel,
} from "../packages/brain-operator/src/index.ts";
import { OwnersManager } from "../packages/brain-operator/src/testing/owners-manager.ts";
import { spawnWalled, WALLED_PROJECT } from "./lab-wall.ts";
import { openPaidRun } from "./project-env.ts";
import { chunk } from "./trial-brain-vision.ts";

type Colour = readonly [number, number, number];
const SQUARES = {
  red: [220, 30, 30],
  blue: [30, 70, 220],
  green: [20, 150, 60],
  black: [20, 20, 20],
} satisfies Record<string, Colour>;
const PAGES = {
  yellow: [250, 225, 90],
  pink: [250, 170, 205],
  orange: [250, 165, 70],
  purple: [170, 120, 220],
} satisfies Record<string, Colour>;
const SCREENS = [
  { width: 3840, height: 2160, square: 56 },
  { width: 1440, height: 900, square: 24 },
];

type Square = { colour: Colour; x: number; y: number };

function draw(screen: (typeof SCREENS)[number], page: Colour, squares: readonly Square[]) {
  const { width, height, square } = screen;
  const pixels = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const line = y * (width * 3 + 1) + 1;
    pixels.fill(Buffer.from(page), line, line + width * 3);
    for (const { colour, x, y: top } of squares)
      if (y >= top && y < top + square)
        pixels.fill(Buffer.from(colour), line + x * 3, line + (x + square) * 3);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND"),
  ]);
}

const unused = () => Promise.reject(new Error("Not on this screen"));

/** A window of coloured squares. A click on the red one changes the page to `after`. */
function inventedScreen(screen: (typeof SCREENS)[number], after: Colour) {
  const { width, height, square } = screen;
  // One in each quarter across, so that none covers another.
  const squares = Object.values(SQUARES)
    .toSorted(() => randomInt(3) - 1)
    .map((colour, at) => ({
      colour,
      x: Math.floor((at * width) / 4) + randomInt(width / 4 - square),
      y: randomInt(height - square),
    }));
  const red = squares.find(({ colour }) => colour === SQUARES.red)!;
  const state = { isHit: false, clicks: [] as { x: number; y: number }[] };
  const window = {
    pid: 42,
    windowId: 7,
    appId: "com.example.squares",
    app: "Squares",
    title: "Squares",
    focused: true,
    hidden: false,
    display: 0,
    bounds: { x: 0, y: 0, width, height },
  };
  const picture = () => draw(screen, state.isHit ? after : [255, 255, 255], squares);
  const native = {
    listWindows: async () => [{ ...window }],
    capture: async () => {
      const png = picture();
      return {
        png,
        digest: createHash("sha256").update(png).digest("hex"),
        width,
        height,
        title: window.title,
        bounds: `0,0,${width},${height}`,
        elements: [],
        accessibility: "unavailable",
        appshotId: "appshot",
        snapshotId: crypto.randomUUID(),
        capabilities: new Set<string>(),
      };
    },
    async input(_window: unknown, _shot: unknown, operation: MacOperation) {
      if (operation.kind === "click") {
        const { x, y } = operation;
        state.clicks.push({ x, y });
        state.isHit ||= x >= red.x && x < red.x + square && y >= red.y && y < red.y + square;
      }
      return { kind: "confirmed", codes: ["Completed"] };
    },
    screen: async () => ({
      png: picture(),
      width,
      height,
      bounds: window.bounds,
      displays: [{ index: 0, primary: true }],
    }),
    menu: unused,
    accessibility: unused,
    sequence: unused,
    activate: unused,
    launch: unused,
  } as unknown as SkyNative;
  const middle = { x: red.x + square / 2, y: red.y + square / 2 };
  return { native, state, middle };
}

const ASK =
  "In the Squares window, click the red square once. Then tell me which colour the page behind the squares has turned.";

async function inside(runs: number, isChat: boolean) {
  if (process.cwd() !== WALLED_PROJECT) throw new Error("Requires the lab wall");
  const model = process.env.OVERSEER_BRAIN_MODEL!;
  const isClaude = isClaudeBrainModel(model);
  const selection = {
    instanceId: isClaude ? ANTHROPIC_PROVIDER : BRAIN_PROVIDER,
    model,
    options: [{ id: "reasoningEffort", value: "medium" }],
  };
  let requests = 0;
  const problems: string[] = [];
  /** What the model answered in the current round, shown where it failed. */
  const steps: string[] = [];
  const manager = new OwnersManager({
    systemPrompt: "You help the owner with their computer. Answer in one short sentence.",
    anthropicKeyFile: process.env.OVERSEER_ANTHROPIC_CREDENTIALS,
    credentialsFile: process.env.OVERSEER_BRAIN_CREDENTIALS,
    onDiagnostic: ({ type, stage, error, status, stopReason, text, toolCalls }) => {
      if (type === "model.start") requests++;
      if (type === "model.end")
        steps.push(`${String(stopReason)}: ${JSON.stringify(text)} ${JSON.stringify(toolCalls)}`);
      if (
        type === "brain.step_failed" ||
        type === "model.request_failed" ||
        type === "model.failed"
      )
        problems.push(`${type} ${stage ?? ""} ${String(error)}`);
      if (type === "model.response" && typeof status === "number" && status >= 400)
        problems.push(`HTTP ${status}`);
    },
  });
  let passed = 0;
  const rounds = Array.from({ length: runs }, () => SCREENS).flat();
  for (const [at, screen] of rounds.entries()) {
    const names = Object.keys(PAGES) as (keyof typeof PAGES)[];
    const name = names[randomInt(names.length)]!;
    const { native, state, middle } = inventedScreen(screen, PAGES[name]);
    const stop = new AbortController();
    const desktop = fittedDesktop(skyDesktop(native), selection);
    const tools = isChat
      ? bindUseComputer(
          () => ({
            brain: manager,
            model: selection,
            locale: "en",
            turns: new ComputerTurns(),
            open: () => desktop,
          }),
          { isCurrent: () => true, admitted: Promise.resolve(true), said: () => [ASK] },
        )
      : bindDesktop(
          desktop,
          {
            id: `run-${at}`,
            signal: stop.signal,
            current: () => true,
            ready: async () => true,
            dispatchable: () => true,
            speechEpoch: () => 0,
            preview: () => undefined,
            finish() {},
            cancel() {},
          },
          {
            readOnly: false,
            lookFirst: true,
            admitted: Promise.resolve(true),
            current: () => true,
            progress: () => true,
          },
        );
    const operator = await manager.create(`squares-${at}`, 1, selection);
    const events = await operator.events(stop.signal);
    const started = performance.now();
    const result = await operator.dispatch(
      {
        kind: "prompt",
        commandId: `ask-${at}`,
        text: ASK,
      },
      { tools },
    );
    let said = "";
    let end = result.kind as string;
    if (result.kind === "accepted")
      for await (const event of events) {
        if (event.kind === "assistant-text") said = event.text;
        if (!["completed", "failed", "cancelled"].includes(event.kind)) continue;
        end = event.kind;
        break;
      }
    stop.abort();
    desktop.dispose();
    const off = state.clicks.map(({ x, y }) => Math.round(Math.hypot(x - middle.x, y - middle.y)));
    const isRight = state.isHit && end === "completed" && said.toLowerCase().includes(name);
    if (isRight) passed++;
    else problems.push(...steps);
    steps.length = 0;
    console.log(
      `${isRight ? "ok  " : "FAIL"} ${screen.width}x${screen.height} ${end}, clicks ${state.clicks.length}, pixels from the middle ${off.join(", ") || "-"} (square ${screen.square}), ${Math.round((performance.now() - started) / 1000)} s\n     true: ${name}, said: ${said}`,
    );
    await manager.discard(operator);
  }
  await manager.close();
  console.log(`${model}: ${passed} of ${rounds.length} right, ${requests} requests`);
  if (problems.length) console.log(problems.join("\n"));
  process.exitCode = passed === rounds.length ? 0 : 1;
}

async function outside() {
  if (!process.env.OVERSEER_BRAIN_MODEL) throw new Error("OVERSEER_BRAIN_MODEL names the model");
  openPaidRun();
  const root = await mkdtemp(join(tmpdir(), "computer-models-"));
  const home = join(root, "lab");
  await mkdir(home);
  const result = join(root, "result.log");
  const output = await open(result, "w", 0o600);
  try {
    const child = await spawnWalled({
      command: ["bun", "--no-env-file", import.meta.path, "--inside", ...process.argv.slice(2)],
      home,
      calls: [],
      serves: [],
      output: output.fd,
      env: {
        OVERSEER_BRAIN_MODEL: process.env.OVERSEER_BRAIN_MODEL,
        OVERSEER_ANTHROPIC_CREDENTIALS: process.env.OVERSEER_ANTHROPIC_CREDENTIALS,
        OVERSEER_BRAIN_CREDENTIALS: process.env.OVERSEER_BRAIN_CREDENTIALS,
      },
    });
    process.exitCode = await child.exited;
    console.log(await readFile(result, "utf8"));
  } finally {
    await output.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      inside: { type: "boolean" },
      chat: { type: "boolean", default: false },
      runs: { type: "string", default: "1" },
    },
  });
  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs takes a whole number");
  if (values.inside) await inside(runs, values.chat);
  else await outside();
}
