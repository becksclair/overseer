import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
  VisionClient,
  VisionReply,
  VisionRequest,
  VisionUsage,
} from "../../packages/camera-vision/src/index.ts";

type SuccessfulReply = Extract<VisionReply, { ok: true }>;

export interface CachedVisionClient extends VisionClient {
  readonly hits: number;
  readonly misses: number;
}

interface StoredReply {
  text: string;
  model: string;
  latencyMs: number;
  firstTextMs?: number;
  usage: VisionUsage;
}

interface SharedCall {
  key: string;
  controller: AbortController;
  promise: Promise<VisionReply>;
  waiters: number;
  settled: boolean;
}

function sha256Hex(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function cacheKeyFor(clientModel: string, request: VisionRequest, settingsKey: string): string {
  return sha256Hex(
    JSON.stringify({
      model: clientModel,
      purpose: request.purpose,
      instructions: request.instructions,
      context: request.context,
      maxOutputTokens: request.maxOutputTokens,
      settingsKey,
      frames: request.frames.map((frame) => ({
        id: frame.id,
        atMs: frame.atMs,
        bytesSha256: sha256Hex(frame.bytes),
      })),
    }),
  );
}

function parseStoredReply(raw: string): SuccessfulReply | undefined {
  try {
    const value = JSON.parse(raw) as Partial<StoredReply>;
    const usage = value.usage as Partial<VisionUsage> | undefined;
    if (
      typeof value.text !== "string" ||
      typeof value.model !== "string" ||
      typeof value.latencyMs !== "number" ||
      !Number.isFinite(value.latencyMs) ||
      (value.firstTextMs !== undefined &&
        (typeof value.firstTextMs !== "number" || !Number.isFinite(value.firstTextMs))) ||
      !usage ||
      typeof usage.inputTokens !== "number" ||
      typeof usage.cachedInputTokens !== "number" ||
      typeof usage.outputTokens !== "number" ||
      !(usage.costUsd === null || typeof usage.costUsd === "number")
    )
      return undefined;
    return {
      ok: true,
      text: value.text,
      model: value.model,
      latencyMs: value.latencyMs,
      ...(value.firstTextMs === undefined ? {} : { firstTextMs: value.firstTextMs }),
      usage: {
        inputTokens: usage.inputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        outputTokens: usage.outputTokens,
        costUsd: usage.costUsd,
      },
    };
  } catch {
    return undefined;
  }
}

function writeAtomically(path: string, contents: string): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, contents, { mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    if (existsSync(temp)) unlinkSync(temp);
    throw error;
  }
}

function abortedReply(model: string): VisionReply {
  return { ok: false, reason: "aborted", message: "Aborted", model, latencyMs: 0 };
}

/**
 * Disk cache for successful vision replies, keyed by the request (minus signal) and settings.
 * Only reply metadata is stored; image bytes never reach disk through this wrapper.
 */
export function withCache(
  client: VisionClient,
  folder: string,
  settingsKey: string,
): CachedVisionClient {
  mkdirSync(folder, { recursive: true });
  let hits = 0;
  let misses = 0;
  const inFlight = new Map<string, SharedCall>();

  const waitForCall = (shared: SharedCall, signal?: AbortSignal): Promise<VisionReply> => {
    shared.waiters += 1;
    let left = false;
    const leave = (aborted: boolean): void => {
      if (left) return;
      left = true;
      shared.waiters -= 1;
      if (aborted && shared.waiters === 0 && !shared.settled) {
        shared.controller.abort();
        if (inFlight.get(shared.key) === shared) inFlight.delete(shared.key);
      }
    };

    if (!signal) {
      return shared.promise.finally(() => {
        leave(false);
      });
    }

    return new Promise<VisionReply>((resolve, reject) => {
      const onAbort = (): void => {
        leave(true);
        resolve(abortedReply(client.model));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      shared.promise.then(
        (reply) => {
          if (left) return;
          signal.removeEventListener("abort", onAbort);
          leave(false);
          resolve(reply);
        },
        (error: unknown) => {
          if (left) return;
          signal.removeEventListener("abort", onAbort);
          leave(false);
          reject(error);
        },
      );
    });
  };

  return {
    model: client.model,
    get hits() {
      return hits;
    },
    get misses() {
      return misses;
    },
    async look(request: VisionRequest): Promise<VisionReply> {
      if (request.signal?.aborted) return abortedReply(client.model);

      const key = cacheKeyFor(client.model, request, settingsKey);
      const path = join(folder, `${key}.json`);
      if (existsSync(path)) {
        const cached = parseStoredReply(readFileSync(path, "utf8"));
        if (cached) {
          hits += 1;
          return cached;
        }
      }

      let shared = inFlight.get(key);
      if (!shared) {
        const controller = new AbortController();
        const entry: SharedCall = {
          key,
          controller,
          promise: undefined as unknown as Promise<VisionReply>,
          waiters: 0,
          settled: false,
        };
        shared = entry;
        inFlight.set(key, entry);
        misses += 1;
        entry.promise = (async (): Promise<VisionReply> => {
          await Promise.resolve();
          try {
            const reply = await client.look({
              purpose: request.purpose,
              instructions: request.instructions,
              context: request.context,
              frames: request.frames,
              maxOutputTokens: request.maxOutputTokens,
              signal: controller.signal,
            });
            if (reply.ok) {
              const stored: StoredReply = {
                text: reply.text,
                model: reply.model,
                latencyMs: reply.latencyMs,
                ...(reply.firstTextMs === undefined ? {} : { firstTextMs: reply.firstTextMs }),
                usage: reply.usage,
              };
              writeAtomically(path, JSON.stringify(stored));
            }
            return reply;
          } finally {
            entry.settled = true;
            if (inFlight.get(key) === entry) inFlight.delete(key);
          }
        })();
        entry.promise.catch(() => undefined);
      }

      return waitForCall(shared, request.signal);
    },
  };
}

export type { SuccessfulReply };
