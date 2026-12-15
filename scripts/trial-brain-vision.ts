/** One opt-in foreground Brain turn. The synthetic window and transcript live only in memory. */
import { randomInt } from "node:crypto";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import {
  BrainOperatorManager,
  brainRunReceipt,
  FIREWORKS_BRAIN_MODEL,
  FIREWORKS_PROVIDER,
  type BrainTranscriptRecord,
} from "../packages/brain-operator/src/index.ts";
import * as contract from "../packages/operator-contract/src/index.ts";

const inputSchema = contract.operatorModelSelectionSchema.pick({}).strict();
const tool = "sky_cua_observe";
const prompt = "Briefly describe the selected window.";
const systemPrompt =
  "Call sky_cua_observe once. Return only the digits visible in the description, with no other text.";
const toolDescription = "Get a concise description of the one selected window.";
const endpoint = "https://api.fireworks.ai/inference/v1/chat/completions";
const skyFence = /^<(untrusted_data_[a-f0-9]{32}) source="sky-cua">([^<]+)<\/\1>$/u;
const imageBytes =
  /image_url|data:[\w.+-]+\/|;base64,|iVBORw0KGgo|89504e470d0a1a0a|137,80,78,71|"0":137,"1":80/i;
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

function chunk(type: string, data = Buffer.alloc(0)) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(type, 4);
  bytes.set(data, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

export function digitWindow(code = String(randomInt(100_000, 1_000_000))) {
  if (!/^\d{6}$/.test(code)) throw new Error("Expected six digits");
  const scale = 16;
  const width = 44 * scale;
  const height = 11 * scale;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // Eight-bit grayscale, no ancillary chunks.
  const glyphs = [...code].map((digit) => digits[Number(digit)]!);
  const pixels = Buffer.alloc((width + 1) * height, 255);
  for (let y = 0; y < height; y++) {
    const row = y * (width + 1);
    pixels[row] = 0; // No filter.
    for (const [i, glyph] of glyphs.entries()) {
      const bits = glyph[Math.floor(y / scale) - 2] ?? 0;
      for (let x = 0; x < 5; x++) {
        const start = row + 1 + (2 + 7 * i + x) * scale;
        if (bits & (16 >> x)) pixels.fill(0, start, start + scale);
      }
    }
  }
  const png = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND"),
  ]);
  return { code, png };
}

type Observation = (input: { png: Uint8Array; isCurrent: () => boolean }) => unknown;
class TrialFailure extends Error {}

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new TrialFailure(reason);
}

export function visionTrial({ code, png }: ReturnType<typeof digitWindow>, observe: Observation) {
  let image = "data:image/png;base64," + png.toString("base64");
  let calls = 0;
  let attempts = 0;
  let requests = 0;
  let callId = "";
  let foregroundTag = "";
  let childTag = "";
  let description = "";
  const binding: contract.OperatorToolBinding = {
    tools: [
      {
        name: tool,
        description: toolDescription,
        inputSchema,
        validateRawArguments: true,
      },
    ],
    async invoke(name, args, { signal, toolCallId }) {
      calls++;
      check(
        requests === 1 && calls === 1 && name === tool && inputSchema.safeParse(args).success,
        "Unexpected call",
      );
      callId = toolCallId;
      return observe({ png, isCurrent: () => !signal?.aborted });
    },
  };

  // Count attempts separately so rejecting a bad request also blocks any retry.
  function beforeSend(url: string, init?: RequestInit) {
    attempts++;
    check(
      attempts === requests + 1 &&
        attempts <= 3 &&
        url === endpoint &&
        init?.method === "POST" &&
        init.redirect === "error" &&
        typeof init.body === "string",
      "Unexpected transport",
    );
    const body = JSON.parse(init.body);
    check(
      body.model === FIREWORKS_BRAIN_MODEL &&
        body.reasoning_effort === "high" &&
        body.stream === true,
      "Wrong route",
    );
    const [system, user, assistant, result, group] = body.messages;
    check(system.role === "system" && user.role === "user", "Wrong message order");
    if (attempts === 1) {
      foregroundTag = system.content.match(/untrusted_data_[a-f0-9]{32}/u)?.[0];
      check(body.messages.length === 2 && foregroundTag, "Missing foreground fence");
    } else {
      const call = { id: callId, type: "function", function: { name: tool, arguments: "{}" } };
      check(
        calls === 1 &&
          callId &&
          assistant.role === "assistant" &&
          isDeepStrictEqual(assistant.tool_calls, [call]) &&
          result.role === "tool" &&
          result.tool_call_id === callId,
        "Mismatched observation call",
      );
    }
    if (attempts === 2) {
      const fence = skyFence.exec(result.content);
      check(fence && fence[1] !== foregroundTag, "Missing child fence");
      childTag = fence[1]!;
      const label = JSON.parse(fence[2]!);
      check(
        !("tools" in body) &&
          !("tool_choice" in body) &&
          body.messages.length === 5 &&
          !assistant.content &&
          label.tool === tool &&
          label.toolCallId === callId &&
          /pixels.*untrusted/i.test(label.warning) &&
          group.role === "user" &&
          isDeepStrictEqual(group.content, [
            { type: "text", text: result.content },
            { type: "image_url", image_url: { url: image } },
          ]),
        "Wrong child input",
      );
      group.content.pop(); // Inspect the parsed copy without the one expected PNG.
      image = "";
    } else {
      check(body.tools?.length === 1 && body.tools[0].function.name === tool, "Wrong tool list");
    }

    const metadata = JSON.stringify(body);
    check(!imageBytes.test(metadata) && !privateData.test(metadata), "Unsafe request");
    if (attempts === 2) {
      check(
        ![foregroundTag, prompt, systemPrompt, toolDescription].some((s) => metadata.includes(s)),
        "Foreground context in child",
      );
    } else if (attempts === 3) {
      const fence = skyFence.exec(result.content);
      const text = fence && JSON.parse(fence[2]!);
      check(
        body.messages.length === 4 &&
          system.content.includes(foregroundTag) &&
          fence?.[1] === foregroundTag &&
          typeof text === "string" &&
          text.match(/\d+/g)?.includes(code) &&
          !metadata.includes(childTag),
        "Missing fenced code",
      );
      description = result.content;
      result.content = "";
    }
    check(!JSON.stringify(body).includes(code), "Leaked challenge");
    requests++;
  }

  function verify(records: BrainTranscriptRecord[], answer: string, keyFile: string) {
    const receipt = brainRunReceipt(records);
    check(
      attempts === 3 &&
        requests === 3 &&
        calls === 1 &&
        description &&
        receipt.admitted.length === 1 &&
        receipt.admitted[0] === "observe" &&
        receipt.terminal?.kind === "completed" &&
        !receipt.open &&
        answer.trim() === code,
      "Incomplete or incorrect answer",
    );
    const results = records
      .filter((r) => r.kind === "message")
      .map((r) => JSON.parse(r.payload).message)
      .filter((m) => m.role === "toolResult");
    check(
      results.length === 1 &&
        results[0].toolName === tool &&
        results[0].toolCallId === callId &&
        results[0].details === "exclude-from-memory" &&
        !results[0].isError &&
        results[0].content.length === 1 &&
        results[0].content[0].type === "text" &&
        results[0].content[0].text === description,
      "Wrong tool result",
    );
    const saved = JSON.stringify([records, receipt]).replaceAll("\\", "");
    check(
      png.every((byte) => byte === 0) &&
        !records.some((r) => r.capture?.role === "assistant") &&
        !saved.includes(childTag) &&
        !saved.includes(keyFile) &&
        !imageBytes.test(saved) &&
        !privateData.test(saved),
      "Unsafe transcript",
    );
    return {
      model: FIREWORKS_BRAIN_MODEL,
      effort: "high",
      requests,
      observations: calls,
      matched: true,
    };
  }

  return { binding, beforeSend, verify };
}

async function live(fireworksKeyFile: string) {
  const computerObservation = "computerObservation" in contract && contract.computerObservation;
  check(typeof computerObservation === "function", "Missing observation support");
  const trial = visionTrial(digitWindow(), (input) => computerObservation(input));
  const records: BrainTranscriptRecord[] = [];
  const manager = new BrainOperatorManager({
    fireworksKeyFile,
    systemPrompt,
    transcripts: { load: () => records.slice(), commit: (_, record) => records.push(record) },
  });
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) => {
      trial.beforeSend(String(input), init);
      return original(input, init);
    },
    { preconnect: original.preconnect },
  );

  try {
    const operator = await manager.create("vision", 1, {
      instanceId: FIREWORKS_PROVIDER,
      model: FIREWORKS_BRAIN_MODEL,
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    const events = await operator.events(AbortSignal.timeout(90_000));
    const admission = await operator.dispatch(
      {
        kind: "prompt",
        commandId: "observe",
        text: prompt,
      },
      { tools: trial.binding },
    );
    check(admission.kind === "accepted", "Admission failed");
    let answer = "";
    for await (const event of events) {
      if (event.kind === "assistant-text") answer = event.text;
      if (event.kind === "completed") return trial.verify(records, answer, fireworksKeyFile);
      if (event.kind === "failed" || event.kind === "cancelled") break;
    }
    throw new TrialFailure("No completed run");
  } finally {
    await manager.close();
    globalThis.fetch = original;
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3 || process.argv[2] !== "--live") {
    console.error("Usage: bun run scripts/trial-brain-vision.ts --live");
    process.exitCode = 1;
  } else {
    try {
      const path = process.env.OVERSEER_FIREWORKS_KEY_FILE;
      check(path && isAbsolute(path), "Missing key file");
      console.log(JSON.stringify(await live(path)));
    } catch (error) {
      console.error(
        "Fireworks vision proof failed",
        error instanceof TrialFailure ? error.message : "",
      );
      process.exitCode = 1;
    }
  }
}
