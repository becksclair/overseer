import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { HindsightMemoryError, readBoundedText } from "./hindsight-memory-mcp.ts";
import { memoryRecallInput } from "./hindsight-memory.ts";
import type { HindsightProfile } from "./hindsight-profile.ts";

type Role = "companion" | "capture";
export type CollectiveFetch = (
  url: string,
  init: RequestInit & { proxy: false },
) => Promise<Response>;

const identity = z.object({
  peer_id: z.string(),
  role: z.enum(["companion", "capture"]),
  bank_id: z.string(),
  scope: z.enum(["production", "development"]),
  private_only: z.boolean(),
});
const recalled = z.object({
  bank_id: z.string(),
  viewer: z.string(),
  domains: z.array(z.string()),
  items: z.array(z.object({ text: z.string(), domain: z.string(), owner: z.string().nullable() })),
});
const accepted = z.object({
  bank_id: z.string(),
  operation_id: z.uuid(),
  document_ids: z.tuple([z.string()]),
});
const receipt = z.object({
  bank_id: z.string(),
  operation_id: z.uuid(),
  status: z.enum(["accepted", "queued", "running", "completed", "failed", "refused"]),
  terminal: z.boolean(),
});

function invalid() {
  return new HindsightMemoryError("configuration", "Check the scoped Collective memory settings.");
}

function unavailable() {
  return new HindsightMemoryError("unavailable", "Collective memory is unavailable.");
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const grant = /^(?=.{1,8192}$)[A-Za-z0-9._~+/-]+=*$/;

export function collectiveSettings(environment: NodeJS.ProcessEnv, profile: HindsightProfile) {
  const prefix =
    profile === "production" ? "OVERSEER_HINDSIGHT_PRODUCTION_" : "OVERSEER_HINDSIGHT_DEV_";
  if (!Object.keys(environment).some((key) => key.startsWith(prefix))) return;
  const setting = (field: string) => environment[prefix + field];
  const base = URL.parse(setting("BASE_URL") ?? "");
  const peer = setting("PEER_ID");
  const bank = setting("BANK_ID");
  const companion = setting("COMPANION_TOKEN");
  const capture = setting("CAPTURE") === "1" ? setting("CAPTURE_TOKEN") : undefined;
  if (
    !base ||
    base.protocol !== "https:" ||
    base.username ||
    base.password ||
    /[?#]/.test(base.href) ||
    peer !== (profile === "production" ? "kate" : "kate-dev") ||
    !bank ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(bank) ||
    !companion ||
    !grant.test(companion) ||
    (setting("CAPTURE") === "1" && (!capture || !grant.test(capture) || capture === companion))
  )
    throw invalid();

  if (profile === "development") {
    const production = new Set([
      environment.OVERSEER_HINDSIGHT_PRODUCTION_COMPANION_TOKEN,
      environment.OVERSEER_HINDSIGHT_PRODUCTION_CAPTURE_TOKEN,
    ]);
    if (production.has(companion) || (capture && production.has(capture))) throw invalid();
  }

  const root = base.href.replace(/\/+$/, "") + "/ext/overseer/v1";
  return { root, peer, bank, profile, companion, capture };
}

type Settings = NonNullable<ReturnType<typeof collectiveSettings>>;

/** Collective uses one logical alias for many physical banks. The grant's verified
 * peer and deployment scope determine where reads and writes actually go. */
export class CollectiveMemory {
  readonly recallInput = memoryRecallInput.extend({ query: z.string().trim().min(1).max(2000) });
  /** The service rejects the entire record above 32 KiB. Buffer.write preserves scalar boundaries. */
  captureText(text: string) {
    const limit = 32_768;
    if (Buffer.byteLength(text) <= limit) return text;
    const prefix = Buffer.alloc(limit);
    const length = prefix.write(text);
    return prefix.toString("utf8", 0, length);
  }

  readonly #lifetime = new AbortController();
  readonly destination: string;
  readonly documentId = (id: string) => "collective-" + digest(JSON.stringify(["overseer", id]));

  constructor(
    private readonly settings: Settings,
    private readonly transport: CollectiveFetch = fetch,
  ) {
    const { root, peer, bank, profile } = settings;
    this.destination = digest(JSON.stringify(["collective", profile, peer, bank, root]));
  }

  async #request(role: Role, path: string, signal: AbortSignal, body?: unknown, key?: string) {
    const token = this.settings[role];
    if (!token || signal.aborted) throw unavailable();
    try {
      const response = await this.transport(this.settings.root + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: "Bearer " + token,
          ...(body !== undefined && { "content-type": "application/json" }),
          ...(key && { "idempotency-key": key }),
        },
        redirect: "error",
        proxy: false,
        body: JSON.stringify(body),
        signal,
      });
      if (response.status !== (path === "/retain" ? 202 : 200) || !response.body) {
        await response.body?.cancel();
        if (path === "/identity" && [401, 403].includes(response.status)) throw invalid();
        throw unavailable();
      }
      // Native recalls include supporting evidence, even though only the claim text reaches Brain.
      const limit = path === "/recall" ? 2 * 1024 * 1024 : 64 * 1024;
      return JSON.parse(await readBoundedText(response.body, limit)) as unknown;
    } catch (error) {
      if (error instanceof HindsightMemoryError) throw error;
      throw unavailable();
    }
  }

  async #verify(role: Role, signal: AbortSignal) {
    const result = identity.safeParse(await this.#request(role, "/identity", signal)).data;
    const { peer, bank, profile } = this.settings;
    if (
      !result ||
      result.role !== role ||
      result.peer_id !== peer ||
      result.bank_id !== bank ||
      result.scope !== profile ||
      ((role === "capture" || profile === "development") && !result.private_only)
    )
      throw invalid();
    return result;
  }

  async verifyAccess() {
    const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(10_000)]);
    await this.#verify("companion", signal);
    if (this.settings.capture) await this.#verify("capture", signal);
  }

  async recall(input: unknown, canDispatch?: () => boolean, cancelled?: AbortSignal) {
    const request = this.recallInput.safeParse(input).data;
    if (!request) throw unavailable();
    const signal = AbortSignal.any([
      this.#lifetime.signal,
      AbortSignal.timeout(70_000),
      ...(cancelled ? [cancelled] : []),
    ]);
    const { private_only } = await this.#verify("companion", signal);
    if (canDispatch && !canDispatch()) throw unavailable();
    const result = recalled.safeParse(
      await this.#request("companion", "/recall", signal, {
        query: request.query,
        limit: 16,
      }),
    ).data;
    const { peer, bank } = this.settings;
    const allowed = new Set(["private:" + peer, "relationship:" + peer]);
    if (!private_only) allowed.add("shared");
    if (
      !result ||
      result.bank_id !== bank ||
      result.viewer !== peer ||
      !result.domains.every((domain) => allowed.has(domain)) ||
      !result.items.every(
        ({ domain, owner }) =>
          result.domains.includes(domain) && owner === (domain === "shared" ? null : peer),
      )
    )
      throw unavailable();

    return {
      source: "hindsight" as const,
      trust: "untrusted" as const,
      results: result.items.slice(0, 16).map((item) => ({ text: item.text.slice(0, 4000) })),
    };
  }

  async retain(
    id: string,
    { content }: { content: string },
    options: {
      captureRole?: "user" | "assistant";
      session: string;
      occurredAt?: string;
      canDispatch: () => boolean;
    },
  ) {
    if (!options.captureRole || !options.occurredAt) throw unavailable();
    const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(60_000)]);
    await this.#verify("capture", signal);
    const { peer, bank } = this.settings;
    const user = options.captureRole === "user";
    const documentId = this.documentId(id);
    const record = JSON.stringify({
      system: "overseer",
      original_id: id,
      text: content,
      scope: "agent_private",
      owner: peer,
      author: user ? "bex" : peer,
      observer: peer,
      observed: null,
      recipient: user ? peer : "bex",
      session: options.session,
      kind: "statement",
      event_time: options.occurredAt,
      time_kind: "source",
    });
    if (signal.aborted || !options.canDispatch()) throw unavailable();
    try {
      const operation = accepted.safeParse(
        await this.#request(
          "capture",
          "/retain",
          signal,
          {
            bank_id: peer,
            async: true,
            items: [
              {
                content,
                document_id: documentId,
                strategy: "verbatim",
                metadata: { record, fingerprint: digest(record) },
              },
            ],
          },
          id,
        ),
      ).data;
      if (!operation || operation.bank_id !== bank || operation.document_ids[0] !== documentId)
        throw unavailable();

      for (;;) {
        const status = receipt.safeParse(
          await this.#request("capture", "/receipts/" + operation.operation_id, signal),
        ).data;
        if (
          !status ||
          status.bank_id !== bank ||
          status.operation_id !== operation.operation_id ||
          status.terminal !== ["completed", "failed", "refused"].includes(status.status)
        )
          throw unavailable();
        if (status.terminal) {
          if (status.status !== "completed") throw unavailable();
          return;
        }
        await delay(1000, undefined, { signal });
      }
    } catch {
      throw new HindsightMemoryError("retain-unconfirmed", "Collective did not confirm retention.");
    }
  }

  async close() {
    this.#lifetime.abort();
  }
}
