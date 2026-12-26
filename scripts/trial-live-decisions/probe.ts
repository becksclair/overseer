/**
 * One paid, synthetic WebRTC call. See docs/spikes/live-decisions-2026-12-14.md.
 * The existing gateway runs unchanged, and only its routing reaches the simulated
 * operator. Trigger predictions are recorded and never acted on. Never connect this
 * probe to a real operator or microphone.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import {
  loadBundledPersonas,
  OPENAI_LIVE_CALL_RULES,
  SPOKEN_FAREWELL_RULE,
} from "../../packages/personas/src/index.ts";
import {
  type FunctionCall,
  OpenAiLiveGateway,
  createDecisionsClassifier,
} from "../../packages/provider-openai/src/index.ts";
import { activeQuestion, measure, type Delta, type Prediction, type Verdict } from "./measure.ts";
import { projectOpenAiKey } from "../project-env.ts";

const sleep = "Run the shell command sleep forty-five and tell me when it has finished.";
const branch = "Please check the branch.";
const commit = "What does the last commit in the Overseer project change?";
const cases = {
  cancel: [sleep, "Actually never mind cancel that.", 7000],
  never: ["Count the lines in the readme file.", "Never mind, cancel that.", 5200],
  stop: [sleep, "Stop the command, please.", 5000],
  drop: [branch, "Forget it. I don't need that anymore.", 5000],
  who: [commit, "Also tell me who wrote it.", 3000],
  last: [branch, "Also the last commit.", 5000],
  revise: [commit, "Actually, just tell me the name of the author instead.", 5000],
  reverse: [
    sleep,
    "Cancel that. Actually, keep it running and also tell me how long it took.",
    5300,
  ],
  chat: [branch, "Nice weather.", 4700],
  how: [commit, "How are you?", 5000],
  negative: [sleep, "Don't cancel that. Take your time.", 5000],
  quote: [branch, "My favorite button says cancel. Funny, right?", 5000],
  wait: ["How many watches do I have active?", "", 35000],
} as const;
type Case = keyof typeof cases;

function clip(dir: string, name: string, text: string) {
  const aiff = join(dir, name + ".aiff");
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir };
  const say = Bun.spawnSync(["/usr/bin/say", "-v", "Samantha", "-r", "167", "-o", aiff, text], {
    env,
  });
  if (!say.success) throw new Error("Cannot synthesize caller");
  const wav = Bun.spawnSync(
    [
      "ffmpeg",
      "-v",
      "error",
      "-i",
      aiff,
      "-af",
      "areverse,silenceremove=start_periods=1:start_duration=0.02:start_threshold=-48dB:start_silence=0.06,areverse",
      "-ar",
      "24000",
      "-ac",
      "1",
      "-f",
      "wav",
      "pipe:1",
    ],
    { env },
  );
  if (!wav.success || !wav.stdout.length) throw new Error("Cannot convert caller audio");
  return wav.stdout.toString("base64");
}

async function until(test: () => boolean | Promise<boolean>, ms: number, label: string) {
  const limit = Date.now() + ms;
  while (!(await test())) {
    if (Date.now() >= limit) throw new Error("Timed out waiting for " + label);
    await Bun.sleep(25);
  }
}

async function probe(page: Page, dir: string, key: string, name: Case, shadow: boolean) {
  const [opening, follow, gap] = cases[name];
  const first = clip(dir, "first", opening);
  const second = follow && clip(dir, "second", follow);
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "peer.ts")],
    target: "browser",
    format: "iife",
  });
  if (!build.success) throw new Error("Could not bundle media peer");
  await page.route("**/*", (route) => route.abort());
  await page.addScriptTag({ content: await build.outputs[0]!.text() });

  const voiceSessionId = crypto.randomUUID();
  const persona = loadBundledPersonas().get("sky")!;
  const deltas: Delta[] = [];
  const predictions: Prediction[] = [];
  const standalone: Verdict[] = [];
  const actions: string[] = [];
  const handoffs: number[] = [];
  let steered = false;
  let triggerInputTokens = 0;
  let triggerModel: string | undefined;
  const requests: { model: string; inputTokens: number }[] = [];
  let posts = 0;
  let task: FunctionCall | undefined;
  let socket: WebSocket | undefined;
  let ready = false,
    armed = false,
    failed = false,
    attached = false;
  const classify = createDecisionsClassifier({
    apiKey: key,
    fetch: (async (url, init) => {
      if (url !== "https://api.openai.com/v1/decisions" || ++posts > 5)
        throw new Error("Unexpected classifier request");
      const response = await fetch(url, { ...init, redirect: "error" });
      if (response.ok) {
        const { model, usage } = await response.clone().json();
        requests.push({ model, inputTokens: usage.input_tokens });
      }
      return response;
    }) as typeof fetch,
    onError: () => {
      failed = true;
    },
  });
  const gateway = new OpenAiLiveGateway({
    apiKey: key,
    recordCalls: false,
    // Keep the greeting constant between arms.
    async fetch(url, init) {
      if (url !== "https://api.openai.com/v1/live/sessions") throw new Error("Unexpected request");
      const body = JSON.parse(String(init?.body));
      body.session.store = false;
      body.session.input[0].content[0].text =
        "The call just connected. Pick up the way you would for someone you know: one short greeting in your own voice, bright and quick, like a happy 'hey, you!', then stop and let them speak. Do not list what you can do.";
      return fetch(url, { ...init, body: JSON.stringify(body), redirect: "error" });
    },
    async socketFactory(url, options) {
      // A second socket voids the sample, but the gateway still needs it to end the paid session.
      if (socket) failed = true;
      const BunWebSocket = WebSocket as unknown as new (
        url: string,
        options?: { headers?: Record<string, string> },
      ) => WebSocket;
      const ws = new BunWebSocket(url, options);
      socket = ws;
      ws.addEventListener("message", ({ data }) => {
        const at = Date.now();
        const e = JSON.parse(String(data));
        if (e.type === "error") failed = true;
        if (e.type === "session.started") attached = e.session.delegation.type === "client";
        if (e.type === "session.delegation.created") handoffs.push(at);
        if (e.type === "session.updated" && e.client_event_id === "enable") armed = true;
        if (e.type === "decision.item.created" && e.client_event_id === "context") ready = true;
        if (e.type === "session.input_transcript.delta")
          deltas.push({ id: e.event_id, at, text: e.delta });
        if (
          e.type === "decision.event" &&
          e.source_event_type === "session.input_transcript.delta" &&
          e.trigger_id &&
          e.delegation_id === null &&
          e.event.type === "decision.completed"
        ) {
          const decision = e.event.decision;
          if (triggerModel && decision.model !== triggerModel) failed = true;
          triggerModel = decision.model;
          triggerInputTokens += decision.usage.input_tokens;
          predictions.push({ source: e.source_event_id, at, answers: e.event.decision.answers });
        }
      });
      return {
        get readyState() {
          return ws.readyState;
        },
        send: (data) => ws.send(data),
        close: () => ws.close(),
        on: (event, fn) => ws.addEventListener(event, fn),
      };
    },
    onError: () => {
      failed = true;
    },
    activeTask: () => task?.instruction,
    async classify(request) {
      const start = Date.now();
      const intent = await classify(request);
      if (request.activeTask) standalone.push({ start, at: Date.now(), intent });
      return intent;
    },
    async onFunctionCall(call) {
      actions.push(call.name);
      if (call.name === "delegate_to_operator" && call.instruction && actions.length === 1) {
        task = call;
        if (!shadow) {
          ready = true;
          return;
        }
        const { trigger, item } = await activeQuestion(call.instruction);
        socket!.send(
          JSON.stringify({
            type: "session.update",
            event_id: "enable",
            session: { triggers: [trigger] },
          }),
        );
        await until(() => armed, 2500, "trigger acknowledgement");
        socket!.send(JSON.stringify({ type: "decision.item.create", event_id: "context", item }));
      } else if (call.name === "cancel_operator_task" && task) {
        await gateway.sendFunctionOutput({ ...call, output: { status: "cancellation_requested" } });
        await gateway.sendFunctionOutput({ ...task, output: { status: "cancelled" } });
        task = undefined;
      } else if (call.name === "steer_operator" && task) {
        steered = true;
        await gateway.sendFunctionOutput({ ...call, output: { status: "steered" } });
      } else failed = true;
    },
  });

  const signal = AbortSignal.timeout(70_000);
  const close = () => gateway.closeCall(voiceSessionId);
  signal.addEventListener("abort", close, { once: true });
  try {
    const sdp = await page.evaluate(() => window.trialPeer.offer());
    const { answerSdp } = await gateway.createCall({
      voiceSessionId,
      sdp,
      signal,
      persona: {
        voice: persona.voices.openai,
        effectiveLiveInstructions: [
          persona.raw.live,
          OPENAI_LIVE_CALL_RULES,
          SPOKEN_FAREWELL_RULE,
        ].join("\n\n"),
      },
    });
    await page.evaluate((answer) => window.trialPeer.answer(answer), answerSdp);
    await until(
      () => attached && page.evaluate(() => window.trialPeer.ready()),
      8000,
      "client delegation",
    );
    await until(
      () =>
        page.evaluate(() => {
          const last = window.trialPeer.last();
          return last > 0 && Date.now() - last > 460;
        }),
      6000,
      "greeting",
    );
    const { end } = await page.evaluate((wav) => window.trialPeer.say(wav), first);
    await until(() => ready, 10000, "simulated pending task");
    await Bun.sleep(Math.max(0, end + gap - Date.now()));
    if (!task || failed) throw new Error("No pending task");
    const spoken = second
      ? await page.evaluate((wav) => window.trialPeer.say(wav), second)
      : undefined;
    if (spoken) {
      await Bun.sleep(6500);
      await until(() => standalone.length > 0, 3800, "active verdict");
    }
    if (task) {
      let summary = "The file has ten lines.";
      if (name === "wait") summary = "You have zero active watches.";
      if (opening === branch)
        summary = "The current branch is main." + (steered ? " The last commit fixed a typo." : "");
      if (opening === sleep)
        summary = steered ? "The command finished in forty-five seconds." : "The command finished.";
      if (opening === commit) {
        summary = "The last commit fixed a typo in the readme.";
        if (steered)
          summary =
            name === "revise"
              ? "The author is Alex."
              : "The last commit fixed a typo. Alex wrote it.";
      }
      await gateway.sendFunctionOutput({ ...task, output: { status: "completed", summary } });
      task = undefined;
    }
    if (shadow) {
      socket!.send(
        JSON.stringify({ type: "session.update", event_id: "disable", session: { triggers: [] } }),
      );
      socket!.send(
        JSON.stringify({
          type: "decision.item.delete",
          event_id: "remove",
          item_id: "msg_current",
        }),
      );
    }
    await Bun.sleep(11400);
    close();
    await until(() => page.evaluate(() => !!window.trialPeer.finalUsage()), 4000, "Live close");
    const usage = await page.evaluate(() => window.trialPeer.finalUsage());
    const webm = await page.evaluate(() => window.trialPeer.recording());
    writeFileSync(join(dir, "call.webm"), Buffer.from(webm, "base64"), { mode: 0o600 });
    if (failed || signal.aborted) throw new Error("Incomplete call");
    const timing =
      spoken &&
      (await measure(
        spoken.end,
        deltas.filter((d) => d.at >= spoken.start),
        predictions,
        standalone,
      ));
    return {
      name,
      shadow,
      actions,
      posts,
      usage,
      requests,
      triggerModel,
      triggerInputTokens,
      followUpHandoffs: spoken && handoffs.filter((at) => at >= spoken.start).length,
      gapMs: spoken && spoken.start - end,
      timing,
    };
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}

if (import.meta.main) {
  const [mode, name, ...extra] = Bun.argv.slice(2);
  if (
    (mode !== "--live-control" && mode !== "--live-trigger") ||
    !name ||
    !Object.hasOwn(cases, name) ||
    extra.length
  )
    throw new Error(
      "One paid call: --live-control or --live-trigger followed by " +
        Object.keys(cases).join(" | "),
    );
  const key = projectOpenAiKey();
  if (!key) throw new Error("OPENAI_API_KEY is needed for this trial");
  const dir = mkdtempSync(join(tmpdir(), "live-decisions-"));
  console.log("Trial directory", dir);
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    chromiumSandbox: true,
    env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH },
    args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-networking"],
  });
  try {
    const report = await probe(
      await browser.newPage({ permissions: [] }),
      dir,
      key,
      name as Case,
      mode === "--live-trigger",
    );
    writeFileSync(join(dir, "result.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
    console.log(report);
  } finally {
    await browser.close();
  }
}
