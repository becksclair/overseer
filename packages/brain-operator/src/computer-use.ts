import { createHash } from "node:crypto";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { consumeComputerObservation, skyCuaObserveTool } from "@overseer/operator-contract";
import { completionsAmbientSettings } from "./chat-completions.ts";
import { type fireworksRoute, separateFireworksAnswer } from "./fireworks.ts";

export const OBSERVE = skyCuaObserveTool.name;
export const COMPUTER_SOURCE = "sky-cua";
const MAX_PNG_BYTES = 8 * 1024 * 1024;
const MAX_VISUAL_ANSWER = 8_000;
const PNG_START = Buffer.from("89504e470d0a1a0a", "hex");
const PNG_END = Buffer.from("0000000049454e44ae426082", "hex");

type Frame = {
  toolCallId: string;
  label: string;
  signal: AbortSignal;
  current: () => boolean;
  data: string;
};

/** One dispatch. Only the provider's copy of its immediate continuation can carry pixels. */
export class ObservationRun {
  readonly #released = Promise.withResolvers<void>();
  #frame?: Frame;
  #sent = false;
  #prefix?: string;

  constructor(
    readonly route: ReturnType<typeof fireworksRoute>,
    readonly verifyObservation?: () => Promise<boolean>,
  ) {}

  get delivered() {
    return this.#sent && this.#frame?.current();
  }

  release() {
    this.#frame = undefined;
    this.#released.resolve();
  }

  async prepare(result: unknown, toolCallId: string, label: string, run: AbortSignal) {
    const ready = Promise.withResolvers<void>();
    // Keep the host's single-use lease alive through the answer, including its original deadline.
    const claimed = consumeComputerObservation(
      result,
      async ({ png, isCurrent, signal: expiry }) => {
        const signal = AbortSignal.any([run, expiry]);
        const current = () => {
          try {
            return !signal.aborted && isCurrent();
          } catch {
            return false;
          }
        };
        const data = await abortable(() => encode(png, current), signal);
        this.#frame = { toolCallId, label, signal, current, data };
        ready.resolve();
        await this.#released.promise;
      },
    );
    if (!claimed) throw new Error("Missing observation");
    void claimed.catch(ready.reject);
    await ready.promise;
  }

  async verify() {
    const frame = this.#frame;
    try {
      if (!frame?.current()) return false;
      if (this.verifyObservation && !(await abortable(this.verifyObservation, frame.signal)))
        return false;
      return frame.current();
    } catch {
      return false;
    }
  }

  async stream(ctx: TranscriptContext, options?: SimpleStreamOptions) {
    const { models, model } = this.route;
    const frame = this.#frame;
    if (!frame) {
      return models.streamSimple(model, ctx, {
        ...options,
        onPayload: (body) => {
          this.#prefix = prefix(body, 0);
        },
      });
    }
    try {
      const result = ctx.messages.at(-1);
      if (
        !frame.current() ||
        this.#sent ||
        completionsAmbientSettings().length ||
        result?.role !== "toolResult" ||
        result.isError ||
        result.toolName !== OBSERVE ||
        result.toolCallId !== frame.toolCallId
      )
        throw new Error("Unexpected observation continuation");
      const { data, signal, current, label } = frame;
      frame.data = "";
      const response = models.streamSimple(
        model,
        {
          messages: [
            ...ctx.messages.slice(0, -1),
            {
              ...result,
              content: [...result.content, { type: "image", mimeType: "image/png", data }],
            },
          ],
        },
        {
          ...options,
          signal,
          fetch: this.route.fetchFor({
            validate: (body) => validateContinuation(body, this.#prefix, frame, data),
            admit: () => {
              if (this.#sent || !current()) return false;
              this.#sent = true;
              return true;
            },
          }),
          onPayload(payload) {
            // Pi groups tool images under a synthetic user role. Repeat the tool fence there.
            if (
              !current() ||
              completionsAmbientSettings().length ||
              !payload ||
              typeof payload !== "object" ||
              !("messages" in payload) ||
              !Array.isArray(payload.messages)
            )
              throw new Error("Missing observation payload");
            const group = payload.messages.at(-1);
            if (group?.role !== "user" || group.content?.[0]?.type !== "text")
              throw new Error("Missing observation group");
            group.content[0].text = label;
          },
        },
      );
      // Pi Agent stores partial messages too. Expose only the checked text, never raw deltas,
      // provider metadata, thinking, error echoes or another tool call.
      const answer = await abortable(() => response.result(), signal);
      const text = observationText(answer, data);
      if (!this.#sent || !(await this.verify())) throw new Error("Observation unavailable");
      const { usage, timestamp, durationMs } = answer;
      if (Object.entries(usage).some(([key, n]) => key !== "cost" && !Number.isFinite(n)))
        throw new Error("Invalid observation usage");
      const clean = createAssistantMessageEventStream();
      clean.end({
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp,
        durationMs,
        usage,
        stopReason: "stop",
        content: [{ type: "text", text }],
      });
      return clean;
    } catch {
      throw new Error("Window observation is unavailable");
    }
  }
}

/** Bind the image to the exact conversation and tool declarations that requested it. */
function prefix(body: unknown, suffix: number) {
  if (
    !body ||
    typeof body !== "object" ||
    !("messages" in body) ||
    !Array.isArray(body.messages) ||
    !("tools" in body) ||
    !Array.isArray(body.tools) ||
    body.tools.length !== 1 ||
    body.tools[0]?.function?.name !== OBSERVE ||
    body.messages.length <= suffix
  )
    throw new Error("Missing observation context");
  const messages = suffix ? body.messages.slice(0, -suffix) : body.messages;
  return createHash("sha256")
    .update(JSON.stringify([messages, body.tools]))
    .digest("hex");
}

function validateContinuation(
  body: Record<string, unknown>,
  expected: string | undefined,
  { toolCallId, label }: Frame,
  data: string,
) {
  if (!Array.isArray(body.messages) || prefix(body, 3) !== expected)
    throw new Error("Changed observation context");
  const [call, tool, group] = body.messages.slice(-3);
  const fn = call?.tool_calls?.[0];
  if (
    call?.role !== "assistant" ||
    call.tool_calls?.length !== 1 ||
    fn?.id !== toolCallId ||
    fn.type !== "function" ||
    fn.function?.name !== OBSERVE ||
    fn.function.arguments !== "{}" ||
    tool?.role !== "tool" ||
    tool.tool_call_id !== toolCallId ||
    tool.content !== label ||
    group?.role !== "user" ||
    !Array.isArray(group.content) ||
    group.content.length !== 2 ||
    group.content[0]?.type !== "text" ||
    group.content[0].text !== label ||
    group.content[1]?.type !== "image_url" ||
    group.content[1].image_url?.url !== `data:image/png;base64,${data}`
  )
    throw new Error("Unexpected observation payload");
}

async function encode(png: Uint8Array, current: () => boolean) {
  if (!current() || completionsAmbientSettings().length || png.byteLength > MAX_PNG_BYTES)
    throw new Error("Observation unavailable");
  const bytes = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (!bytes.subarray(0, 8).equals(PNG_START) || !bytes.subarray(-12).equals(PNG_END))
    throw new Error("Invalid observation");
  // Exercise the decoder with a pixel budget. A header probe alone accepts broken image data.
  const image = new Bun.Image(bytes, { maxPixels: 16_777_216 });
  (await image.resize(1, 1).png().bytes()).fill(0);
  if (!current()) throw new Error("Observation expired");
  const data = bytes.toString("base64");
  bytes.fill(0);
  return data;
}

function observationText(answer: AssistantMessage, data: string) {
  if (answer.stopReason !== "stop" || answer.content.some((part) => part.type === "toolCall"))
    throw new Error("Incomplete observation");
  separateFireworksAnswer(answer);
  const text = answer.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("")
    .trim();
  // Ignore wrapping and base64url spelling. Any 64-character echo includes a whole 32-character
  // block, even with a prose prefix. Check against this image so paths and digests can pass.
  const compact = text.replaceAll(/\s/gu, "");
  const blocks = compact
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .match(/[a-z0-9+/]{32}/giu);
  if (
    !text ||
    text.length > MAX_VISUAL_ANSWER ||
    /data:image\/|;base64,|iVBORw0KGgo|89504e470d0a1a0a|137,80,78,71,13,10,26,10/iu.test(compact) ||
    blocks?.some((part) => data.includes(part))
  )
    throw new Error("Invalid observation description");
  return text;
}

/** Settles with `work`, or fails once `signal` aborts: Pi waits for a tool even after an abort. */
export function abortable<T>(work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work();
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    work()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}
