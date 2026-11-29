/**
 * Shared pieces for the minimal-harness spike (Spike 0).
 *
 * Everything here is spike code: it exists to prove that pi-agent-core + pi-ai can back an
 * overseerd-owned agent loop. Nothing in apps/ or packages/ imports it.
 */
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentEvent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import {
  createProvider,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Model,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

/** Owner-only spike credentials, outside the repository. Never ~/.codex/auth.json. */
export const SPIKE_HOME = join(homedir(), ".overseer/spikes/minimal-harness");
export const CODEX_CREDENTIALS = join(SPIKE_HOME, "codex-credentials.json");
export const LEDGER_FILE = join(SPIKE_HOME, "ledger.json");

/** A sentinel that stands in for a metered API key. It is not a real key. */
export const SENTINEL_API_KEY = "sk-spike-sentinel-must-never-leave-this-process";

/** A non-coding persona prompt, standing in for Kate's operator prompt. */
export const KATE_PROMPT = [
  "You are Kate, a personal assistant who runs errands for one person over voice.",
  "You are not a coding assistant. You do not write code, edit files, or talk about repositories.",
  "Use the provided tools to look things up. Answer in one or two short spoken sentences.",
].join("\n");

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`check failed: ${message}`);
}

/**
 * JSON-file CredentialStore. Writes go to a temp file and are renamed into place at 0600, so a
 * crash during refresh never leaves a torn credential and a rotated refresh token is never lost.
 * In-process serialization only; the spike never runs two processes against one file at once.
 */
export class FileCredentialStore implements CredentialStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(readonly path: string) {}

  private async load(): Promise<Record<string, Credential>> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as Record<string, Credential>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  private async save(all: Record<string, Credential>): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(all, null, 2), { mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, this.path);
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task, task);
    this.chain = next.catch(() => undefined);
    return next;
  }

  async read(providerId: string): Promise<Credential | undefined> {
    return (await this.load())[providerId];
  }

  async list(): Promise<readonly CredentialInfo[]> {
    return Object.entries(await this.load()).map(([providerId, c]) => ({
      providerId,
      type: c.type,
    }));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    return this.serial(async () => {
      const all = await this.load();
      const next = await fn(all[providerId]);
      if (next === undefined) return all[providerId];
      all[providerId] = next;
      await this.save(all);
      return next;
    });
  }

  delete(providerId: string): Promise<void> {
    return this.serial(async () => {
      const all = await this.load();
      delete all[providerId];
      await this.save(all);
    });
  }

  async destroy(): Promise<void> {
    await rm(this.path, { force: true });
  }
}

export type WireRecord = {
  host: string;
  path: string;
  method: string;
  /** "bearer:<first 6 chars>…" or "none"; never the token itself. */
  auth: string;
  carriesSentinel: boolean;
  /** Request header names, plus the two identity headers' values. No auth values. */
  headerNames: string[];
  userAgent: string | null;
  originator: string | null;
  status?: number;
};

/**
 * Wraps globalThis.fetch to record where requests go and whether the sentinel key rides along.
 * Codex is forced to SSE in the spike so every model request passes through fetch.
 */
export function recordWire(): { records: WireRecord[]; restore(): void } {
  const original = globalThis.fetch;
  const records: WireRecord[] = [];
  const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const authorization = request.headers.get("authorization") ?? "";
    const body = init?.body;
    const bodyText = typeof body === "string" ? body : "";
    const record: WireRecord = {
      host: url.host,
      path: url.pathname,
      method: request.method,
      auth: authorization
        ? `bearer:${authorization.replace(/^Bearer\s+/i, "").slice(0, 6)}…`
        : "none",
      carriesSentinel:
        authorization.includes(SENTINEL_API_KEY) ||
        bodyText.includes(SENTINEL_API_KEY) ||
        url.href.includes(SENTINEL_API_KEY),
      headerNames: [...request.headers.keys()].toSorted(),
      userAgent: request.headers.get("user-agent"),
      originator: request.headers.get("originator"),
    };
    records.push(record);
    const response = await original(input, init);
    record.status = response.status;
    return response;
  };
  globalThis.fetch = Object.assign(wrapped, { preconnect: original.preconnect });
  return { records, restore: () => (globalThis.fetch = original) };
}

const factsParameters = {
  type: "object",
  properties: { topic: { type: "string", description: "What to look up" } },
  required: ["topic"],
  additionalProperties: false,
} as const;

/** The notebook entry the cheap-lane and Codex gates grade answers against. */
export const PHARMACY_FACT = "The pharmacy on Calle Mayor closes at 20:30 on weekdays.";

/** Fast deterministic read tool. */
export const lookupFact: AgentTool<any> = {
  name: "lookup_fact",
  label: "Look up a fact",
  description: "Look up a short fact from the household notebook by topic.",
  parameters: factsParameters,
  execute: async (_id, params: { topic: string }) => {
    const facts: Record<string, string> = {
      pharmacy: PHARMACY_FACT,
      parcel: "Parcel code for the locker is 4417.",
    };
    const key = Object.keys(facts).find((k) => params.topic.toLowerCase().includes(k));
    const text = key ? facts[key]! : `No notebook entry for ${params.topic}.`;
    return { content: [{ type: "text", text }], details: { topic: params.topic } };
  },
};

/** 1.5 s tool that honours its abort signal. */
export const slowCheck: AgentTool<any> = {
  name: "slow_check",
  label: "Slow check",
  description: "Check the status of a delivery. Takes a moment.",
  parameters: factsParameters,
  execute: (_id, params: { topic: string }, signal) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          resolve({
            content: [
              { type: "text", text: `Delivery ${params.topic}: out for delivery, ETA 14:10.` },
            ],
            details: { topic: params.topic },
          }),
        1500,
      );
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("slow_check aborted"));
      });
    }),
};

/** Always fails. */
export const brokenTool: AgentTool<any> = {
  name: "broken_tool",
  label: "Broken tool",
  description: "A tool that is currently out of order.",
  parameters: factsParameters,
  execute: async () => {
    throw new Error("broken_tool: upstream service unavailable");
  },
};

export const SPIKE_TOOLS = [lookupFact, slowCheck, brokenTool];

/** The subset of Overseer's OperatorEvent kinds the brain must be able to produce. */
export type ProjectedEvent =
  | { kind: "progress"; text: string; itemId: string }
  | { kind: "assistant-text"; delta: string }
  | { kind: "completed" }
  | { kind: "failed"; message: string }
  | { kind: "cancelled" };

/** Maps one Pi agent event to zero or more Overseer operator events. */
export function projectEvent(event: AgentEvent): ProjectedEvent[] {
  switch (event.type) {
    case "message_update":
      return event.assistantMessageEvent.type === "text_delta"
        ? [{ kind: "assistant-text", delta: event.assistantMessageEvent.delta }]
        : [];
    case "tool_execution_start":
      return [{ kind: "progress", text: `Running ${event.toolName}`, itemId: event.toolCallId }];
    case "tool_execution_end":
      return [
        {
          kind: "progress",
          text: `${event.toolName} ${event.isError ? "failed" : "finished"}`,
          itemId: event.toolCallId,
        },
      ];
    case "agent_end": {
      const last = event.messages.toReversed().find((m) => m.role === "assistant");
      if (last?.role === "assistant" && last.stopReason === "aborted")
        return [{ kind: "cancelled" }];
      if (last?.role === "assistant" && last.stopReason === "error")
        return [{ kind: "failed", message: last.errorMessage ?? "unknown error" }];
      return [{ kind: "completed" }];
    }
    default:
      return [];
  }
}

/** Tool-call ids that have no matching toolResult. A strict provider rejects these with a 400. */
export function orphanedToolCalls(messages: readonly AgentMessage[]): string[] {
  const results = new Set(messages.flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : [])));
  return messages.flatMap((m) =>
    m.role === "assistant"
      ? m.content.flatMap((block) =>
          block.type === "toolCall" && !results.has(block.id) ? [block.id] : [],
        )
      : [],
  );
}

/** Ollama's local daemon, which proxies `:cloud` / `-cloud` models to ollama.com. */
export function ollamaProvider(modelIds: readonly string[]) {
  const baseUrl = "http://127.0.0.1:11434/v1";
  const models: Model<"openai-completions">[] = modelIds.map((id) => ({
    id,
    name: `${id} (Ollama)`,
    api: "openai-completions",
    provider: "ollama",
    baseUrl,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_000,
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
  }));
  return createProvider({
    id: "ollama",
    name: "Ollama",
    baseUrl,
    // The local daemon ignores the key, but pi-ai 1.6.0's completions adapter rejects a request
    // without one, contrary to the README's keyless example.
    auth: {
      apiKey: { name: "Ollama", resolve: async () => ({ auth: { apiKey: "ollama-local" } }) },
    },
    models,
    api: openAICompletionsApi(),
  });
}

/** 20:30 in 24-hour form, or 8:30 marked as evening. "8:30 a.m." is wrong and must not pass. */
export function saysPharmacyCloses(text: string): boolean {
  const evening = String.raw`\s*(p\.?\s?m\b|(in the |this )?evening|tonight)`;
  return new RegExp(String.raw`20[:.h]30|\b8[:.]30${evening}|half past eight${evening}`, "i").test(
    text,
  );
}

export function textOf(message: AgentMessage | undefined): string {
  if (!message || message.role !== "assistant") return "";
  return message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
}
