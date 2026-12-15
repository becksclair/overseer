import { expect, test } from "bun:test";
import { crc32, inflateSync } from "node:zlib";
import { FIREWORKS_BRAIN_MODEL } from "../packages/brain-operator/src/index.ts";
import { digitWindow, visionTrial } from "./trial-brain-vision.ts";

test("the PNG has only pixels and six independently readable glyphs", () => {
  expect(digitWindow().code).toMatch(/^[1-9]\d{5}$/);
  expect(() => digitWindow("secret")).toThrow();
  const { png } = digitWindow("123456");
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  let offset = 8;
  function read(type: string) {
    const end = offset + 8 + png.readUInt32BE(offset);
    expect(png.toString("ascii", offset + 4, offset + 8)).toBe(type);
    expect(crc32(png.subarray(offset + 4, end))).toBe(png.readUInt32BE(end));
    const data = png.subarray(offset + 8, end);
    offset = end + 4;
    return data;
  }
  const header = read("IHDR");
  expect([header.readUInt32BE(), header.readUInt32BE(4), header[8], header[9]]).toEqual([
    704, 176, 8, 0,
  ]);
  const pixels = inflateSync(read("IDAT"));
  expect(pixels.length).toBe(705 * 176);
  expect(read("IEND").length).toBe(0);
  expect(offset).toBe(png.length);
  const rows = Array.from({ length: 7 }, (_, y) =>
    Array.from({ length: 40 }, (_pixel, x) =>
      pixels[(y + 2) * 16 * 705 + 1 + (x + 2) * 16] ? "." : "#",
    ).join(""),
  );
  expect(rows).toEqual([
    "..#.....###...####......#...#####...###.",
    ".##....#...#......#....##...#......#....",
    "..#........#......#...#.#...#......#....",
    "..#.......#....###...#..#...####...####.",
    "..#......#........#..#####......#..#...#",
    "..#.....#.........#.....#.......#..#...#",
    ".###...#####..####......#...####....###.",
  ]);
});

const challenge = digitWindow("287904");
const tool = "sky_cua_observe";
const path = "/fixture/private";
const endpoint = "https://api.fireworks.ai/inference/v1/chat/completions";
const tag = "untrusted_data_" + "a".repeat(32);
const description = `<${tag} source="sky-cua">"Digits: ${challenge.code}"</${tag}>`;
const system = { role: "system", content: tag };
const prompt = { role: "user", content: "Describe the selected window." };
const foreground = { tools: [{ function: { name: tool } }], messages: [system, prompt] };
const image = {
  type: "image_url",
  image_url: { url: "data:image/png;base64," + challenge.png.toString("base64") },
};
const child = { messages: [{ role: "user", content: [image] }] };
const result = { role: "tool", content: description };
const final = { ...foreground, messages: [system, prompt, { role: "assistant" }, result] };
const call = { toolCallId: "fixture" };
const records = [
  { kind: "admission", payload: JSON.stringify({ commandId: "observe", run: 1 }) },
  {
    kind: "message",
    payload: JSON.stringify({
      message: {
        role: "toolResult",
        toolName: tool,
        content: [{ type: "text", text: description }],
      },
    }),
  },
  { kind: "event", payload: JSON.stringify({ event: { kind: "completed" } }) },
];

function fixture() {
  const trial = visionTrial(challenge, ({ png, isCurrent }) => {
    expect(png).toEqual(challenge.png);
    expect(isCurrent()).toBeTrue();
  });
  const send = (body: object, url = endpoint) =>
    trial.beforeSend(url, {
      method: "POST",
      redirect: "error",
      body: JSON.stringify({
        model: FIREWORKS_BRAIN_MODEL,
        reasoning_effort: "high",
        stream: true,
        ...body,
      }),
    });
  return { ...trial, send };
}

async function requested() {
  const trial = fixture();
  trial.send(foreground);
  await trial.binding.invoke(tool, {}, call);
  return trial;
}

test("only one strict empty observation is available", async () => {
  const { binding, send } = fixture();
  const [definition] = binding.tools;
  expect(binding.tools).toHaveLength(1);
  expect(definition).toMatchObject({ name: tool, validateRawArguments: true });
  send(foreground);
  await expect(binding.invoke(tool, { question: "anything" }, call)).rejects.toThrow(
    "Unexpected call",
  );
  const trial = await requested();
  await expect(trial.binding.invoke(tool, {}, call)).rejects.toThrow("Unexpected call");
});

test("only the exact Fireworks route can carry the hidden challenge to a single toolless child", async () => {
  expect(() => fixture().send(foreground, "https://example.invalid")).toThrow();
  for (const extra of [
    { model: "fallback" },
    { reasoning_effort: "low" },
    { title: challenge.code },
    { image },
  ]) {
    expect(() => fixture().send({ ...foreground, ...extra })).toThrow();
  }
  for (const invalid of [
    foreground,
    { ...child, tools: foreground.tools },
    { ...child, name: challenge.code },
    { messages: [{ role: "user", content: [image, image] }] },
  ]) {
    const trial = await requested();
    expect(() => trial.send(invalid)).toThrow();
    expect(() => trial.send(child)).toThrow();
  }
  for (const content of [
    challenge.code,
    description.replace(tag, "wrong"),
    description.replace(challenge.code, "123456"),
  ]) {
    const trial = await requested();
    trial.send(child);
    const messages = [...final.messages.slice(0, -1), { ...result, content }];
    expect(() => trial.send({ ...final, messages })).toThrow("Missing fenced code");
  }
});

test("requires a matching fenced result, exact completed answer and clean records, emitting counts only", async () => {
  const trial = await requested();
  trial.send(child);
  trial.send(final);
  expect(trial.verify(records, challenge.code, path)).toEqual({
    model: FIREWORKS_BRAIN_MODEL,
    effort: "high",
    requests: 3,
    observations: 1,
    matched: true,
  });
  expect(() => trial.verify(records, "code " + challenge.code, path)).toThrow();
  expect(() => trial.verify(records.slice(0, -1), challenge.code, path)).toThrow();
  expect(() =>
    trial.verify(
      records.filter((r) => r.kind !== "message"),
      challenge.code,
      path,
    ),
  ).toThrow();
  for (const detail of [
    image,
    challenge.png,
    new Uint8Array(challenge.png),
    challenge.png.toString("base64"),
    "fw_fixture",
    path,
    { windowHandle: "reuse" },
    { observationId: "again" },
  ]) {
    const leaked = {
      kind: "message",
      payload: JSON.stringify({ message: { role: "assistant", detail } }),
    };
    expect(() => trial.verify([...records, leaked], challenge.code, path)).toThrow(
      "Unsafe transcript",
    );
  }
  expect(() => trial.send(final)).toThrow();
});
