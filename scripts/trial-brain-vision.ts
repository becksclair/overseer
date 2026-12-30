/**
 * Opt-in foreground Brain same-context Pi vision proof (2 Fireworks DeepSeek High requests,
 * 1 native foreground image, retained prior dialogue, sanitized timing/cache/usage telemetry,
 * and no persisted images or replay). Synthetic window and transcript live only in memory.
 */
import { randomInt } from "node:crypto";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import { openPaidRun } from "./project-env.ts";
import {
  brainRunReceipt,
  FIREWORKS_BRAIN_MODEL,
  FIREWORKS_PROVIDER,
  type BrainTranscriptRecord,
} from "../packages/brain-operator/src/index.ts";
import { OwnersManager } from "../packages/brain-operator/src/testing/owners-manager.ts";
import {
  computerObservation,
  fireworksServedModel,
  skyCuaObserveTool,
  type OperatorToolBinding,
} from "../packages/operator-contract/src/index.ts";

export const FIREWORKS_ENDPOINT = "https://api.fireworks.ai/inference/v1/chat/completions";
export const USAGE = "Usage: OVERSEER_VOICE_PURPOSE=… bun run scripts/trial-brain-vision.ts --live";

const { name: tool, inputSchema } = skyCuaObserveTool;
const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text"] as const;
const PRICE_KEY = /(?:^|[_.-])(cost|price)(?:$|[_.-])/iu;
const skyFence = /^<(untrusted_data_[a-f0-9]{32}) source="sky-cua">([^<]+)<\/\1>$/u;
const imageBytes =
  /image_url|data:[\w.+-]+\/|;base64,|iVBORw0KGgo|89504e470d0a1a0a|137,80,78,71|"0":137,"1":80|"type":"image"/i;
const persistedLinks = /https?:\/\/|file:\/\/|blob:|data:/i;
const privateData =
  /fw_|file:\/\/|"(?:\w*handle|capability|path|(?:window|image|observation|screenshot|snapshot)_?id)":/i;

// Each row is five bits, most significant pixel first.
const digits = [
  [14, 17, 17, 17, 17, 17, 14],
  [4, 12, 4, 4, 4, 4, 14],
  [14, 17, 1, 2, 4, 8, 31],
  [30, 1, 1, 14, 1, 1, 30],
  [2, 6, 10, 18, 31, 2, 2],
  [31, 16, 16, 30, 1, 1, 30],
  [14, 16, 16, 30, 17, 17, 14],
  [31, 1, 2, 4, 8, 8, 8],
  [14, 17, 17, 14, 17, 17, 14],
  [14, 17, 17, 15, 1, 1, 14],
];

const pick = (s: string) => s[randomInt(s.length)]!;
const roundMs = (v: number) => Math.round(Math.max(0, v) * 10) / 10;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
/** One chunk of a PNG file. */
export const chunk = (type: string, data = Buffer.alloc(0)) => {
  const b = Buffer.alloc(data.length + 12);
  b.writeUInt32BE(data.length);
  b.write(type, 4);
  b.set(data, 8);
  b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4);
  return b;
};

export function twoRowDigitWindow(
  topCode = String(randomInt(100_000, 1_000_000)),
  bottomCode?: string,
) {
  let bottom = bottomCode ?? String(randomInt(100_000, 1_000_000));
  if (bottomCode === undefined) {
    while (bottom === topCode) bottom = String(randomInt(100_000, 1_000_000));
  }
  if (!/^\d{6}$/.test(topCode) || !/^\d{6}$/.test(bottom) || topCode === bottom) {
    throw new Error("Expected two distinct six-digit codes");
  }
  const [scale, width, height] = [16, 704, 368];
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // Eight-bit grayscale, no ancillary chunks.
  const rows = [topCode, bottom].map((code) => [...code].map((d) => digits[Number(d)]!));
  const pixels = Buffer.alloc((width + 1) * height, 255);
  for (let y = 0; y < height; y++) {
    const row = y * (width + 1);
    pixels[row] = 0;
    for (const [r, glyphs] of rows.entries()) {
      const bitsRow = Math.floor(y / scale) - (2 + r * 12);
      if (bitsRow < 0 || bitsRow >= 7) continue;
      for (const [i, glyph] of glyphs.entries()) {
        const bits = glyph[bitsRow] ?? 0;
        for (let x = 0; x < 5; x++) {
          const start = row + 1 + (2 + 7 * i + x) * scale;
          if (bits & (16 >> x)) pixels.fill(0, start, start + scale);
        }
      }
    }
  }
  return {
    topCode,
    bottomCode: bottom,
    png: Buffer.concat([
      Buffer.from("89504e470d0a1a0a", "hex"),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(pixels)),
      chunk("IEND"),
    ]),
  };
}

export type VisionChallenge = ReturnType<typeof visionChallenge>;

export function visionChallenge(
  overrides: {
    topCode?: string;
    bottomCode?: string;
    targetRow?: "top" | "bottom";
    prefix?: string;
  } = {},
) {
  const { topCode, bottomCode, png } = twoRowDigitWindow(overrides.topCode, overrides.bottomCode);
  const targetRow: "top" | "bottom" =
    overrides.targetRow ?? (randomInt(0, 2) === 0 ? "top" : "bottom");
  const prefix =
    overrides.prefix ??
    `${pick("ABCDEFGHJKLMNPQRSTUVWXYZ")}${pick("23456789")}${pick("ABCDEFGHJKLMNPQRSTUVWXYZ")}${pick("23456789")}`;
  if (!/^[A-Z0-9]{3,8}$/u.test(prefix) || /^\d{6}$/u.test(prefix)) {
    throw new Error("Expected an alphanumeric session prefix");
  }
  const [targetCode, otherCode] =
    targetRow === "top" ? [topCode, bottomCode] : [bottomCode, topCode];
  return {
    topCode,
    bottomCode,
    targetRow,
    targetCode,
    otherCode,
    prefix,
    expectedAnswer: `${prefix}-${targetCode}`,
    png,
    systemPrompt:
      "Call sky_cua_observe once when asked to check the selected window. " +
      "Follow the readout rule from the earlier conversation and return only the final value, with no extra text.",
    priorUser:
      `For the window check later, remember our session code prefix is ${prefix} and the target row is the ${targetRow} row. ` +
      `When I ask for the readout, reply with only ${prefix}-<six digits> and no other text.`,
    priorAssistant: `Understood. I will use prefix ${prefix}, read the ${targetRow} row, and reply with only ${prefix}-<six digits>.`,
    questionPrompt: "Check the selected window and give the readout.",
  };
}

export class TrialFailure extends Error {}
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new TrialFailure(reason);
}

async function consumeSseTap(
  stream: ReadableStream<Uint8Array> | null,
  index: number,
  startedAt: number,
  now: () => number,
) {
  let firstTokenAt: number | null = null;
  let sawTools = false;
  let finishReason: string | null = null;
  const u = {
    promptTokens: null as number | null,
    completionTokens: null as number | null,
    totalTokens: null as number | null,
    cacheReadTokens: null as number | null,
    usageExposed: false,
    priceExposed: false,
    cost: null as number | null,
  };
  // Only keep enough of the previous chunk to recognize a split delimiter.
  // Some Fireworks streams put a closing tag in content after a reasoning delta.
  let tail = "";
  let inside = false;
  let answerAt: number | null = null;

  function readUsage(raw: Record<string, unknown>) {
    u.usageExposed = true;
    u.promptTokens = num(raw.prompt_tokens) ?? u.promptTokens;
    u.completionTokens = num(raw.completion_tokens) ?? u.completionTokens;
    u.totalTokens = num(raw.total_tokens) ?? u.totalTokens;
    const d = isObj(raw.prompt_tokens_details) ? raw.prompt_tokens_details : undefined;
    u.cacheReadTokens =
      num(d?.cached_tokens) ??
      num(raw.prompt_cache_hit_tokens) ??
      num(raw.cached_tokens) ??
      u.cacheReadTokens;
    for (const [k, v] of Object.entries(raw)) {
      const price = PRICE_KEY.test(k) ? num(v) : null;
      if (price !== null) {
        u.priceExposed = true;
        u.cost ??= price;
      }
    }
  }

  let buf = "";
  const decoder = new TextDecoder("utf-8");
  function feed(chunkText: string, at: number) {
    buf += chunkText;
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl).replace(/\r$/u, "");
      buf = buf.slice(nl + 1);
      const data = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (!data || data === "[DONE]") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        continue;
      }
      if (!isObj(parsed)) continue;
      if (isObj(parsed.usage)) readUsage(parsed.usage);
      const choice =
        Array.isArray(parsed.choices) && isObj(parsed.choices[0]) ? parsed.choices[0] : undefined;
      if (!choice) continue;
      if (!isObj(parsed.usage) && isObj(choice.usage)) readUsage(choice.usage);
      if (typeof choice.finish_reason === "string" && choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
      const delta = isObj(choice.delta) ? choice.delta : undefined;
      if (!delta) continue;
      if (
        REASONING_FIELDS.some((f) => typeof delta[f] === "string" && delta[f].length > 0) ||
        (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0)
      ) {
        firstTokenAt ??= at;
      }
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
        sawTools = true;
        firstTokenAt ??= at;
      }
      if (typeof delta.content === "string" && delta.content.length > 0) {
        firstTokenAt ??= at;
        const text = tail + delta.content;
        const open = text.lastIndexOf("<think>");
        const close = text.lastIndexOf("</think>");
        if (open >= 0 || close >= 0) {
          inside = open > close;
          answerAt = null;
        }
        if (!inside && /\S/u.test(close >= 0 ? text.slice(close + 8) : delta.content))
          answerAt ??= at;
        tail = text.slice(-7);
      }
    }
  }

  if (stream) {
    for await (const value of stream) feed(decoder.decode(value, { stream: true }), now());
  }
  const at = now();
  const finalBytes = decoder.decode();
  if (finalBytes || buf) feed(`${finalBytes}\n`, at);
  const firstFinalAnswerAt =
    sawTools || finishReason === "tool_calls" || finishReason === "function_call" ? null : answerAt;
  return {
    index,
    firstProviderTokenMs: firstTokenAt !== null ? roundMs(firstTokenAt - startedAt) : null,
    firstFinalAnswerMs:
      firstFinalAnswerAt !== null ? roundMs(firstFinalAnswerAt - startedAt) : null,
    wallTimeMs: roundMs(at - startedAt),
    ...u,
    cacheReadHit: u.cacheReadTokens !== null ? u.cacheReadTokens > 0 : null,
    firstFinalAnswerAt,
  };
}

export function tapSseTelemetry(
  response: Response,
  index: number,
  startedAt: number,
  now: () => number = () => performance.now(),
) {
  if (!response.ok || !response.body) {
    return { response, done: consumeSseTap(null, index, startedAt, now) };
  }
  const [clientBody, tapBody] = response.body.tee();
  return {
    response: new Response(clientBody, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    }),
    done: consumeSseTap(tapBody, index, startedAt, now),
  };
}

type Msg = { role?: string; content?: unknown; tool_calls?: unknown; tool_call_id?: unknown };
const textOf = (m: Msg | undefined) =>
  typeof m?.content === "string"
    ? m.content
    : Array.isArray(m?.content)
      ? m.content
          .map((p) => (isObj(p) && p.type === "text" && typeof p.text === "string" ? p.text : ""))
          .join("")
      : "";

export function visionTrial(
  challenge: VisionChallenge,
  observe: (input: { png: Uint8Array; isCurrent: () => boolean }) => unknown,
  options: { endpoint?: string; now?: () => number } = {},
) {
  const endpoint = options.endpoint ?? FIREWORKS_ENDPOINT;
  const now = options.now ?? (() => performance.now());
  const priorMarkers = [
    challenge.prefix,
    challenge.targetRow,
    challenge.priorUser,
    challenge.priorAssistant,
  ];
  let image = "data:image/png;base64," + challenge.png.toString("base64");
  let callId = "";
  let foregroundTag = "";
  let firstPrefix = "";
  let calls = 0;
  let attempts = 0;
  let requests = 0;
  let foregroundImages = 0;
  let firstFailure: TrialFailure | undefined;
  const observed: Array<ReturnType<typeof consumeSseTap>> = [];

  const track = <T>(work: () => T): T => {
    try {
      return work();
    } catch (error) {
      if (error instanceof TrialFailure) firstFailure ??= error;
      throw error;
    }
  };

  function validFence(text: unknown, requireWarning = false) {
    const m = typeof text === "string" ? skyFence.exec(text) : null;
    if (!m || m[1] !== foregroundTag) return false;
    try {
      const p: unknown = JSON.parse(m[2]!);
      return (
        isObj(p) &&
        p.tool === tool &&
        p.toolCallId === callId &&
        (!requireWarning || (typeof p.warning === "string" && /pixels.*untrusted/i.test(p.warning)))
      );
    } catch {
      return false;
    }
  }

  const binding: OperatorToolBinding = {
    tools: [skyCuaObserveTool],
    async invoke(name, args, { signal, toolCallId }) {
      return track(() => {
        calls++;
        check(
          requests === 1 && calls === 1 && name === tool && inputSchema.safeParse(args).success,
          "Unexpected call",
        );
        callId = toolCallId;
        return observe({ png: challenge.png, isCurrent: () => !signal?.aborted });
      });
    },
  };

  function beforeSend(url: string, init?: RequestInit) {
    return track(() => {
      attempts++;
      check(
        attempts === requests + 1 &&
          attempts <= 2 &&
          url === endpoint &&
          init?.method === "POST" &&
          init.redirect === "error" &&
          typeof init.body === "string",
        "Unexpected transport",
      );
      const body = JSON.parse(init.body) as {
        model?: unknown;
        service_tier?: unknown;
        reasoning_effort?: unknown;
        stream?: unknown;
        messages?: Msg[];
        tools?: Array<{ function?: { name?: string } }>;
        tool_choice?: unknown;
      };
      check(
        body.model === fireworksServedModel(FIREWORKS_BRAIN_MODEL) &&
          body.service_tier === "priority" &&
          body.reasoning_effort === "high" &&
          body.stream === true &&
          Array.isArray(body.messages),
        "Wrong route",
      );
      const msgs = body.messages;
      const prefixKey = JSON.stringify([msgs.slice(0, 4), body.tools, body.tool_choice]);

      if (attempts === 1) {
        check(
          msgs.length === 4 &&
            msgs[0]?.role === "system" &&
            typeof msgs[0].content === "string" &&
            msgs[1]?.role === "user" &&
            msgs[2]?.role === "assistant" &&
            msgs[3]?.role === "user",
          "Wrong message order",
        );
        foregroundTag = msgs[0].content.match(/untrusted_data_[a-f0-9]{32}/u)?.[0] ?? "";
        check(foregroundTag, "Missing foreground fence");
        check(
          textOf(msgs[1]).includes(challenge.priorUser) &&
            textOf(msgs[2]).includes(challenge.priorAssistant) &&
            textOf(msgs[3]) === challenge.questionPrompt &&
            !priorMarkers.some((m) => textOf(msgs[3]).includes(m)),
          "Missing prior dialogue",
        );
        check(
          body.tools?.length === 1 && body.tools[0]?.function?.name === tool,
          "Wrong tool list",
        );
        firstPrefix = prefixKey;
      } else {
        check(msgs.length === 7 && prefixKey === firstPrefix, "Context or tools changed");
        const [assistant, result, group] = msgs.slice(4, 7);
        const expectedCall = {
          id: callId,
          type: "function",
          function: { name: tool, arguments: "{}" },
        };
        check(
          calls === 1 &&
            Boolean(callId) &&
            assistant?.role === "assistant" &&
            !assistant.content &&
            isDeepStrictEqual(assistant.tool_calls, [expectedCall]) &&
            result?.role === "tool" &&
            result.tool_call_id === callId,
          "Mismatched observation call",
        );
        const parts = group?.role === "user" && Array.isArray(group.content) ? group.content : [];
        const groupText =
          parts.length === 2 &&
          isObj(parts[0]) &&
          parts[0].type === "text" &&
          typeof parts[0].text === "string"
            ? parts[0].text
            : "";
        check(
          validFence(result.content) &&
            validFence(groupText, true) &&
            !priorMarkers.some((m) => groupText.includes(m)) &&
            isDeepStrictEqual(parts[1], { type: "image_url", image_url: { url: image } }),
          "Wrong foreground image",
        );
        parts.pop();
        image = "";
        foregroundImages++;
      }

      const meta = JSON.stringify(body);
      check(
        !imageBytes.test(meta) &&
          !privateData.test(meta) &&
          !meta.includes(challenge.topCode) &&
          !meta.includes(challenge.bottomCode),
        "Unsafe request",
      );
      return ++requests;
    });
  }

  const wrapFetch = (original: typeof fetch): typeof fetch =>
    Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const index = beforeSend(String(input), init);
        const startedAt = now();
        const tapped = tapSseTelemetry(await original(input, init), index, startedAt, now);
        observed.push(tapped.done);
        return tapped.response;
      },
      { preconnect: original.preconnect },
    );

  async function collectTelemetry(dispatchStartedAt: number, completedAt: number) {
    const items = await Promise.all(observed);
    const last = items.at(-1);
    return {
      totalWallTimeMs: roundMs(completedAt - dispatchStartedAt),
      turnFirstFinalAnswerMs:
        last?.firstFinalAnswerAt != null
          ? roundMs(last.firstFinalAnswerAt - dispatchStartedAt)
          : null,
      perRequest: items.map(({ firstFinalAnswerAt: _at, ...entry }) => entry),
    };
  }

  function verify(
    records: BrainTranscriptRecord[],
    answer: string,
    keyFile: string,
    extras: {
      replayVerified?: boolean;
      telemetry?: Awaited<ReturnType<typeof collectTelemetry>>;
    } = {},
  ) {
    const receipt = brainRunReceipt(records);
    check(
      attempts === 2 &&
        requests === 2 &&
        calls === 1 &&
        foregroundImages === 1 &&
        receipt.admitted.includes("observe") &&
        receipt.terminal?.kind === "completed" &&
        !receipt.open &&
        (extras.replayVerified ?? true) &&
        answer.trim() === challenge.expectedAnswer,
      "Incomplete or incorrect answer",
    );
    const results = records
      .filter((r) => r.kind === "message")
      .map((r) => (JSON.parse(r.payload) as { message?: Record<string, unknown> }).message)
      .filter((m): m is Record<string, unknown> => m?.role === "toolResult");
    const part =
      Array.isArray(results[0]?.content) && results[0].content.length === 1
        ? results[0].content[0]
        : null;
    check(
      results.length === 1 &&
        results[0]?.toolName === tool &&
        results[0]?.toolCallId === callId &&
        results[0]?.details === "exclude-from-memory" &&
        !results[0]?.isError &&
        isObj(part) &&
        part.type === "text" &&
        validFence(part.text),
      "Wrong tool result",
    );
    const saved = JSON.stringify([records, receipt]).replaceAll("\\", "");
    check(
      challenge.png.every((b) => b === 0) &&
        !records.some((r) => r.capture !== undefined) &&
        !saved.includes(keyFile) &&
        !imageBytes.test(saved) &&
        !persistedLinks.test(saved) &&
        !privateData.test(saved),
      "Unsafe transcript",
    );
    const result = {
      model: FIREWORKS_BRAIN_MODEL,
      effort: "high" as const,
      requests,
      observations: calls,
      foregroundImages,
      matched: true as const,
      totalWallTimeMs: extras.telemetry?.totalWallTimeMs ?? null,
      turnFirstFinalAnswerMs: extras.telemetry?.turnFirstFinalAnswerMs ?? null,
      perRequest: extras.telemetry?.perRequest ?? [],
    };
    const out = JSON.stringify(result);
    const secrets = [
      challenge.topCode,
      challenge.bottomCode,
      challenge.prefix,
      challenge.expectedAnswer,
      challenge.priorUser,
      challenge.priorAssistant,
      foregroundTag,
      keyFile,
    ];
    check(
      !secrets.some((s) => out.includes(s)) &&
        !imageBytes.test(out) &&
        !persistedLinks.test(out) &&
        !privateData.test(out),
      "Unsafe telemetry",
    );
    return result;
  }

  return {
    binding,
    beforeSend,
    wrapFetch,
    collectTelemetry,
    counts: () => ({ attempts, requests, calls }),
    get failure() {
      return firstFailure;
    },
    verify,
  };
}

export async function runVisionTrial(options: {
  fireworksKeyFile: string;
  fireworksTestBaseUrl?: string;
  challenge?: VisionChallenge;
  now?: () => number;
  timeoutMs?: number;
}) {
  const challenge = options.challenge ?? visionChallenge();
  const now = options.now ?? (() => performance.now());
  const endpoint = options.fireworksTestBaseUrl
    ? `${options.fireworksTestBaseUrl.replace(/\/+$/u, "")}/chat/completions`
    : FIREWORKS_ENDPOINT;
  const trial = visionTrial(challenge, computerObservation, { endpoint, now });
  const records: BrainTranscriptRecord[] = [];
  const managerOptions = {
    fireworksKeyFile: options.fireworksKeyFile,
    speed: () => "priority" as const,
    ...(options.fireworksTestBaseUrl && { fireworksTestBaseUrl: options.fireworksTestBaseUrl }),
    systemPrompt: challenge.systemPrompt,
    transcripts: {
      load: () => records.slice(),
      commit: (_: string, r: BrainTranscriptRecord) => records.push(r),
    },
  };
  const selection = {
    instanceId: FIREWORKS_PROVIDER,
    model: FIREWORKS_BRAIN_MODEL,
    options: [{ id: "reasoningEffort", value: "high" }],
  };

  const seedManager = new OwnersManager(managerOptions);
  const target = await seedManager
    .create("vision", 1, selection)
    .then((op) => op.target)
    .finally(() => seedManager.close());
  check(
    records.length === 1 && records[0]?.kind === "message",
    "Failed to initialize system prompt",
  );
  const ts = Date.now();
  const priorUser = {
    role: "user",
    content: [{ type: "text", text: challenge.priorUser }],
    timestamp: ts,
  };
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const priorAssistant = {
    role: "assistant",
    api: "openai-completions",
    provider: FIREWORKS_PROVIDER,
    model: FIREWORKS_BRAIN_MODEL,
    content: [{ type: "text", text: challenge.priorAssistant }],
    stopReason: "stop",
    usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
    timestamp: ts,
  };
  records.push(
    {
      kind: "admission",
      payload: JSON.stringify({ commandId: "seed", eligible: false, message: priorUser, run: 1 }),
    },
    { kind: "message", payload: JSON.stringify({ message: priorUser, commandId: "seed" }) },
    { kind: "message", payload: JSON.stringify({ message: priorAssistant }) },
    {
      kind: "event",
      payload: JSON.stringify({
        event: {
          kind: "completed",
          eventId: `${target.threadId}:seed:completed`,
          threadId: target.threadId,
        },
      }),
    },
  );

  async function runBound(resume: boolean, limitMs: number) {
    const manager = new OwnersManager(managerOptions);
    try {
      const operator = await manager.bind(target);
      const events = await operator.events(
        AbortSignal.timeout(limitMs),
        resume ? { resume: true } : undefined,
      );
      const startedAt = now();
      const admission = await operator.dispatch(
        { kind: "prompt", commandId: "observe", text: challenge.questionPrompt },
        { tools: trial.binding },
      );
      check(admission.kind === "accepted", resume ? "Replay admission failed" : "Admission failed");
      let answer = "";
      for await (const event of events) {
        if (event.kind === "assistant-text") answer = event.text;
        if (event.kind === "completed") return { answer, startedAt, completedAt: now() };
        if (event.kind === "failed" || event.kind === "cancelled") break;
      }
      throw (
        trial.failure ??
        new TrialFailure(resume ? "Unexpected replay on resume" : "No completed run")
      );
    } finally {
      await manager.close();
    }
  }

  const originalFetch = globalThis.fetch;
  globalThis.fetch = trial.wrapFetch(originalFetch);
  try {
    const live = await runBound(false, options.timeoutMs ?? 90_000);
    const beforeReplay = trial.counts();
    await runBound(true, 5_000);
    check(isDeepStrictEqual(trial.counts(), beforeReplay), "Unexpected replay on resume");
    const telemetry = await trial.collectTelemetry(live.startedAt, live.completedAt);
    return trial.verify(records, live.answer, options.fireworksKeyFile, {
      replayVerified: true,
      telemetry,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3 || process.argv[2] !== "--live") {
    console.error(USAGE);
    process.exitCode = 1;
  } else {
    // Well over what its two requests cost, which it does not note.
    openPaidRun(0.05);
    try {
      const path = process.env.OVERSEER_FIREWORKS_KEY_FILE;
      check(path && isAbsolute(path), "Missing key file");
      console.log(JSON.stringify(await runVisionTrial({ fireworksKeyFile: path })));
    } catch (error) {
      console.error(
        "Fireworks vision proof failed",
        error instanceof TrialFailure ? error.message : "",
      );
      process.exitCode = 1;
    }
  }
}
