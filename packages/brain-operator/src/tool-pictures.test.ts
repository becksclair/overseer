/**
 * A picture that her JavaScript session emits is one that she can look at, on each provider she runs
 * on. Real operators and wire formats, made-up pictures and loopback providers.
 */
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { type BrainTranscriptRecord, type BrainTranscripts } from "./index.ts";
import { OwnersManager } from "./testing/owners-manager.ts";
import { fixtureAnthropicCredentials, startAnthropicFixture } from "./testing/anthropic-fixture.ts";
import { fixtureCredentials, startCodexSseFixture } from "./testing/codex-sse-fixture.ts";
import { startCompletionsFixture } from "./testing/completions-fixture.ts";
import { untilTerminal } from "./testing/operator-fixture.ts";
import { freshTestDirectory } from "./testing/test-directory.ts";

const ambient = process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_API_KEY;
let cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.toReversed()) await fn();
  cleanup = [];
  if (ambient !== undefined) process.env.ANTHROPIC_API_KEY = ambient;
});

/** A picture as the session returns it. No provider here decodes it. */
const picture = (data: string) => ({ mimeType: "image/png", data, width: 8, height: 6 });
/** A real one, because an attachment is checked. */
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

type Emitted = ReturnType<typeof picture> | { mimeType: string; notShown: string };

const session = (
  images: Emitted[],
  onCall?: () => void,
  source = "node-repl",
): OperatorToolBinding => ({
  tools: [
    {
      name: source === "phone-screen" ? "look_at_phone_screen" : "js",
      description: "Run JavaScript",
      inputSchema: z.looseObject({}),
    },
  ],
  async invoke() {
    onCall?.();
    return {
      kind: "untrusted",
      source,
      data: { text: "drawn", images, isError: false },
    };
  },
});

/** Each provider: the prompt that has it call a tool once, and the pictures in a request to it. */
const PROVIDERS = {
  async claude(transcripts?: BrainTranscripts) {
    const fixture = startAnthropicFixture();
    const manager = new OwnersManager({
      systemPrompt: "Synthetic",
      ...(transcripts && { transcripts }),
      anthropicKeyFile: await fixtureAnthropicCredentials(),
      anthropicTestBaseUrl: fixture.baseUrl,
    });
    cleanup.push(
      () => fixture.stop(),
      () => manager.close(),
    );
    return {
      manager,
      model: { instanceId: "anthropic", model: "claude-sonnet-5-6" },
      callOnce: (tool: string) => (fixture.callToolOnce(tool), "Draw it"),
      requests: () => fixture.requests.map(({ messages }) => messages as unknown[]),
      shown: (part: any) => part.type === "image" && part.source.data,
    };
  },
  async "ChatGPT plan"(transcripts?: BrainTranscripts) {
    const fixture = startCodexSseFixture();
    const manager = new OwnersManager({
      systemPrompt: "Synthetic",
      ...(transcripts && { transcripts }),
      credentialsFile: await fixtureCredentials(),
      baseUrl: fixture.baseUrl,
    });
    cleanup.push(
      () => fixture.stop(),
      () => manager.close(),
    );
    return {
      manager,
      model: { instanceId: "openai-codex", model: "gpt-6.1-terra" },
      callOnce: (tool: string) => `call:${tool} {}`,
      requests: () => fixture.requests.map(({ unspoken }) => JSON.parse(unspoken) as unknown[]),
      shown: (part: any) => part.type === "input_image" && part.image_url.split("base64,")[1],
    };
  },
  async fireworks(transcripts?: BrainTranscripts) {
    const fixture = startCompletionsFixture();
    const keyFile = join(await freshTestDirectory("tool-pictures-"), "key");
    await writeFile(keyFile, "fw_synthetic\n", { mode: 0o600 });
    const manager = new OwnersManager({
      systemPrompt: "Synthetic",
      ...(transcripts && { transcripts }),
      fireworksKeyFile: keyFile,
      fireworksTestBaseUrl: fixture.baseUrl,
    });
    cleanup.push(
      () => fixture.stop(),
      () => manager.close(),
    );
    const requests: unknown[][] = [];
    let toolCall: string | undefined;
    fixture.inspect((messages) => {
      requests.push(messages);
      fixture.end(toolCall ? { finishReason: "tool_calls", toolCall } : {});
      toolCall = undefined;
    });
    return {
      manager,
      model: {
        instanceId: "fireworks",
        model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
      },
      callOnce: (tool: string) => ((toolCall = tool), "Draw it"),
      requests: () => requests,
      shown: (part: any) => part.type === "image_url" && part.image_url.url.split("base64,")[1],
    };
  },
};
type Provider = Awaited<ReturnType<(typeof PROVIDERS)[keyof typeof PROVIDERS]>>;

async function brain(name: keyof typeof PROVIDERS, transcripts?: BrainTranscripts) {
  const provider: Provider = await PROVIDERS[name](transcripts);
  const { manager, model, requests, callOnce, shown } = provider;
  const operator = await manager.create("pictures", 1, {
    ...model,
    options: [{ id: "reasoningEffort", value: "high" }],
  });
  /** The pictures in a request, in order, however deep the provider has them. */
  const picturesIn = (value: unknown): string[] =>
    !value || typeof value !== "object"
      ? []
      : (typeof shown(value) === "string" && [shown(value)]) ||
        Object.values(value).flatMap(picturesIn);
  return {
    /**
     * Has her call `js` once, and open what the owner sent, if anything, after it or before. Returns
     * the pictures in each request, and the last one whole.
     */
    async draw(images: Emitted[], sent?: string, opensFirst = false, source?: string) {
      const before = requests().length;
      const stop = new AbortController();
      cleanup.push(() => stop.abort());
      const events = (await operator.events(stop.signal))[Symbol.asyncIterator]();
      const bytes = Buffer.from(sent ?? "", "base64");
      const file = { filename: "a.png", mime: "image/png" as const, sizeBytes: bytes.length };
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const result = await operator.dispatch(
        {
          kind: "prompt",
          text: callOnce(
            opensFirst
              ? "open_attachments"
              : source === "phone-screen"
                ? "look_at_phone_screen"
                : "js",
          ),
          commandId: crypto.randomUUID(),
        },
        {
          tools: session(images, () => sent && !opensFirst && callOnce("open_attachments"), source),
          ...(sent && {
            uploads: {
              files: [{ ...file, reference: "upload:1" }],
              open: async () => {
                if (opensFirst) callOnce("js");
                return [{ ...file, sha256, dataBase64: sent }];
              },
            },
          }),
        },
      );
      expect(result).toMatchObject({ kind: "accepted" });
      expect((await untilTerminal(events)).at(-1)?.kind).toBe("completed");
      const all = requests().slice(before);
      return { seen: all.map(picturesIn), last: JSON.stringify(all.at(-1)) };
    },
  };
}

const NAMES = Object.keys(PROVIDERS) as (keyof typeof PROVIDERS)[];
const count = (text: string, part: string) => text.split(part).length - 1;

test.each(NAMES)("%s shows her the pictures she emitted, in order", async (name) => {
  const at = await brain(name);
  const { seen, last } = await at.draw([
    picture("RklSU1Q="),
    { mimeType: "image/png", notShown: "Broken" },
    picture("U0VDT05E"),
  ]);
  expect(seen).toEqual([[], ["RklSU1Q=", "U0VDT05E"]]);

  // Each is there once, as a picture. The text beside it says which is which.
  expect([count(last, "RklSU1Q="), count(last, "U0VDT05E")]).toEqual([1, 1]);
  for (const said of ["drawn", "Broken", "width", '\\"picture\\"']) expect(last).toContain(said);
});

test.each(NAMES)("%s shows her photos from the phone, apps and Picture Studio", async (name) => {
  const at = await brain(name);
  const photo = await at.draw([picture("RklSU1Q=")], undefined, false, "phone_files");
  expect(photo.seen.at(-1)).toEqual(["RklSU1Q="]);
  expect(count(photo.last, "RklSU1Q=")).toBe(1);
  const sent = await at.draw([picture("QVBQ")], undefined, false, "portable-mcp");
  expect(sent.seen.at(-1)).toContain("QVBQ");
  const studio = await at.draw([picture("U1RVRElP")], undefined, false, "pictures");
  expect(studio.seen.at(-1)).toContain("U1RVRElP");
  const other = await at.draw([picture("U0VDT05E")], undefined, false, "local-files");
  expect(other.seen.at(-1)).not.toContain("U0VDT05E");
});

test.each(NAMES)("%s gets the newest pictures that a request has room for", async (name) => {
  const at = await brain(name);
  const large = Array.from("ABCDEF", (letter) => letter.repeat(4_000_000));
  const { seen, last } = await at.draw(large.map(picture));
  expect(seen[1]!.map((data) => data[0]).join("")).toBe("BCDEF");
  expect(count(last, "is not shown in this request")).toBe(1);

  const small = Array.from({ length: 60 }, (_, index) => btoa(`picture ${index}`));
  expect((await at.draw(small.map(picture))).seen.at(-1)).toEqual(small.slice(-50));
});

test.each(["claude", "fireworks"] as const)(
  "%s takes them beside a picture that the owner sent",
  async (name) => {
    const at = await brain(name);
    // She can emit the very picture that she was sent.
    for (const own of ["T1dO", PIXEL]) {
      const { seen } = await at.draw([picture(own)], PIXEL);
      expect(seen.at(-1)!.slice(-2)).toEqual([own, PIXEL]);
      const later = await at.draw([picture(own)], PIXEL, true);
      expect(later.seen.at(-1)!.slice(-2)).toEqual([PIXEL, own]);
    }
  },
);

test.each(NAMES)("%s: a picture is not kept, and after a restart she is told so", async (name) => {
  const records: BrainTranscriptRecord[] = [];
  const transcripts: BrainTranscripts = {
    load: () => structuredClone(records),
    commit: (_, record) => void records.push(structuredClone(record)),
  };
  const { seen } = await (await brain(name, transcripts)).draw([picture("S0VQVA==")]);
  expect(seen.at(-1)).toEqual(["S0VQVA=="]);
  const kept = JSON.stringify(records);
  expect(kept).toContain("drawn");
  expect(kept).not.toContain("S0VQVA==");

  const again = await (await brain(name, transcripts)).draw([picture("TkVX")]);
  expect(again.seen).toEqual([[], ["TkVX"]]);
  expect(again.last).toContain("The pictures of this result are not kept with it");
});

test.each(NAMES)(
  "%s: phone screen text and picture reach the model but stay out of the saved tool receipt",
  async (name) => {
    const records: BrainTranscriptRecord[] = [];
    const at = await brain(name, {
      load: () => structuredClone(records),
      commit: (_, record) => void records.push(structuredClone(record)),
    });
    const result = await at.draw([picture(PIXEL)], undefined, false, "phone-screen");
    expect(result.seen.at(-1)?.[0] === PIXEL).toBeTrue();
    expect(result.last).toContain("drawn");
    // The Codex fixture echoes its input in its reply. Inspect the tool receipt itself.
    const saved = JSON.stringify(
      records.filter(
        ({ kind, payload }) =>
          kind === "message" && JSON.parse(payload).message?.role === "toolResult",
      ),
    );
    expect(saved).toContain("Phone screen viewed");
    expect(saved.includes(PIXEL)).toBeFalse();
    expect(saved).not.toContain("drawn");
  },
);
