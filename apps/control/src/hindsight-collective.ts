import type { Database } from "bun:sqlite";
import type { includeExchange } from "./hindsight-exchange.ts";
import { withLater } from "./hindsight-later.ts";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { areNamed, joinSources, type SourceLabel } from "@overseer/protocol";
import { z } from "zod";
import { claimLine, readClaimLine } from "./claim-line.ts";
import {
  HindsightMemoryError,
  HindsightReplyTooLarge,
  readBoundedText,
} from "./hindsight-memory-mcp.ts";
import { memoryRecallInput } from "./hindsight-memory.ts";
import { importState, type ImportOperation } from "./hindsight-imports.ts";
import type { HindsightProfile } from "./hindsight-profile.ts";
import type { HindsightReceipts } from "./hindsight-receipts.ts";
import type { OutdatedRules } from "./hindsight-rules.ts";
import { WHOLE_MEMORY_CHARS, type Claim } from "./hindsight-recall.ts";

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
const cardPath = "/context/bex";
export const ownerCardEntries = z.array(
  z.object({
    text: z.string().trim().min(1),
    authority: z.enum(["generated", "source_reported", "operator_policy"]),
  }),
);
const ownerCard = z.object({
  bank_id: z.string(),
  observer: z.literal("kate"),
  subject: z.literal("bex"),
  entries: ownerCardEntries,
});
export type OwnerCardEntries = z.infer<typeof ownerCardEntries>;
export type OwnerCardRefresh = "fresh" | "unchanged" | "offline" | "unavailable" | "cleared";

const recalled = z.object({
  bank_id: z.string(),
  viewer: z.string(),
  domains: z.array(z.string()),
  truncated: z.boolean().optional(),
  omitted: z.array(z.object({ count: z.number().int().nonnegative() })).optional(),
  items: z.array(
    z.object({
      domain: z.string(),
      owner: z.string().nullable(),
      // Whose it is decides about the whole answer. The rest concerns one memory alone.
      text: z.string().optional().catch(undefined),
      claim_id: z.string().optional().catch(undefined),
      derivation: z.string().optional().catch(undefined),
      /** When the newest of its sources was said. */
      mentioned_at: z.string().optional().catch(undefined),
      source_fact_ids: z.array(z.string()).catch([]),
      /** Who wrote each of its sources. */
      provenance: z
        .array(
          z
            .object({
              author: z.string().optional().catch(undefined),
              document_id: z.string().optional().catch(undefined),
            })
            .catch({}),
        )
        .catch([]),
    }),
  ),
});
const accepted = z.object({
  bank_id: z.string(),
  operation_id: z.uuid(),
  document_ids: z.array(z.string()),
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

// The extension limits each statement, not the turn. Keep a single ordered
// retain operation so a partial acknowledgement cannot advance a second write.
const captureBytes = 32_768;
// The service cuts a statement after 3,000 characters, with its envelope counted, and recall returns
// the pieces on their own. A text whose first line names its sources has to stay in one piece.
// Bytes are never fewer than characters. This leaves 300, of which its byline takes about 100.
const uncutBytes = 2_700;
// So that splitting always gets on, however long the ID of a session is.
const minPartBytes = 500;
const recallLimit = 40; // Collective RecallBody.MAX_LIMIT. There is no upstream cursor.
const recallBytes = 2 * 1024 * 1024;
// JSON can expand a byte to a six-byte escape before evidence is added.
const reducedRecallLimit = Math.floor(recallBytes / (6 * captureBytes));

// Collective requires account IDs in its byline. Keep both voices next to
// the words as well, so consolidation can resolve the apparent conflict.
const dialogueLine = (speaker: string, listener: string) =>
  `The byline identifies storage accounts. In the actual conversation, ${speaker} told ${listener}: `;

export function readStatement(content: string, record: Record<string, unknown>): Claim {
  const claim = readClaimLine(content);
  const { speaker, listener } = record;
  if (typeof speaker !== "string" || typeof listener !== "string") return claim;
  const prefix = dialogueLine(speaker, listener);
  if (!claim.text.startsWith(prefix)) return claim;
  return { ...claim, speaker, listener, text: claim.text.slice(prefix.length) };
}

type Found = z.infer<typeof recalled>["items"][number];
type Shown = {
  claim: Claim;
  /** The request that saved it, if this daemon did, and when it was said. */
  saved?: { id: string; at: string };
};

// Verbatim claims can include Collective's store._envelope. Its byline and
// record are untrusted presentation data, never evidence of authority. A memory that cannot be read
// is left out.
function displayClaim(found: Found, peer: string): Shown | undefined {
  const { text: whole, domain, owner } = found;
  if (whole === undefined) return;
  const item = { text: whole, domain, owner };
  if (!item.text.startsWith("SOURCE PROVENANCE\n"))
    return {
      claim: {
        ...item,
        ...(found.derivation === "consolidated_observation" && { derived: true }),
        ...(found.mentioned_at && { eventTime: found.mentioned_at }),
      },
    };
  const header = /^SOURCE PROVENANCE\n([^\n]+)\n[^\n]*\nORIGINAL CONTENT\n/.exec(item.text);
  if (!header) return;
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(header[1]!);
  } catch {
    return;
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) return;
  const text = item.text.slice(header[0].length);
  // Others write to these banks too. Only what this daemon saved has a line that names its sources.
  const isOwn = record.system === "overseer" && (record.author === "bex" || record.author === peer);
  const own = { ...item, ...(isOwn ? readStatement(text, record) : { text }) };
  const sourceRole =
    record.author === "bex" ? "user" : record.author === peer ? "assistant" : undefined;
  // Preserve the source's date and authorship as untrusted data so two
  // conflicting memories can be distinguished. Never forward the full header.
  const attributed = {
    ...own,
    ...(sourceRole && ({ sourceRole } as const)),
    ...(!sourceRole && typeof record.author === "string" && { sourceAuthor: record.author }),
    ...(typeof record.event_time === "string" && { eventTime: record.event_time }),
    ...(typeof record.time_kind === "string" && { timeKind: record.time_kind }),
  } as const;
  const id = record.turn_id ?? record.original_id;
  const saved = isOwn &&
    typeof id === "string" &&
    typeof record.event_time === "string" && { saved: { id, at: record.event_time } };
  if (record.part === undefined && record.parts === undefined && record.turn_id === undefined)
    return { claim: attributed, ...saved };
  const part = Number(record.part);
  const parts = Number(record.parts);
  // Ranking can omit sibling documents. Even the last part is not a whole turn.
  const claim = {
    ...attributed,
    partial: true,
    ...(Number.isSafeInteger(part) &&
      Number.isSafeInteger(parts) &&
      part > 0 &&
      part <= parts &&
      String(part) === record.part &&
      String(parts) === record.parts && { part, parts }),
  };
  return { claim, ...saved };
}

/** In pieces of at most `maxBytes`, which together have every word. */
export function statements(content: string, maxBytes: number, readably: boolean) {
  if (Buffer.byteLength(content) <= maxBytes) return [{ text: content, offset: 0 }];
  const bytes = Buffer.from(content);
  const parts: { text: string; offset: number }[] = [];
  for (let offset = 0; offset < bytes.length;) {
    let end = Math.min(offset + maxBytes, bytes.length);
    // Back up over UTF-8 continuation bytes before slicing.
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    if (readably && end < bytes.length) {
      // After a line, a sentence or a word, if one ends in the second half.
      const half = offset + maxBytes / 2;
      const cuts = ["\n", ". ", " "].map((mark) => {
        const last = bytes.lastIndexOf(mark, end - mark.length);
        return last < 0 ? last : last + mark.length;
      });
      end = cuts.find((cut) => cut > half) ?? end;
    }
    const text = bytes.toString("utf8", offset, end);
    // A blank statement would invalidate the entire batch. Preserve its gap in the offsets.
    if (text.trim()) parts.push({ text, offset });
    offset = end;
  }
  return parts;
}

/** Collective uses one logical alias for many physical banks. The grant's verified
 * peer and deployment scope determine where reads and writes actually go. */
export class CollectiveMemory {
  readonly recallInput = memoryRecallInput.extend({ query: z.string().trim().min(1).max(2000) });
  readonly #lifetime = new AbortController();
  #captureReady?: Promise<z.infer<typeof identity>>;
  #revokeCard?: () => void;
  /** Tells what was spoken on a call. Without it, nothing is said of how a memory came about. */
  receipts?: Pick<HindsightReceipts, "spoken" | "database">;
  get withdrawals() {
    return this.receipts ? importState(this.receipts.database).revision : 0;
  }

  /** Tells from which of these memories rules were saved that are no longer as they were. */
  outdatedRules?: (
    saved: readonly { id: string; at: string }[],
  ) => ReadonlyMap<string, OutdatedRules>;
  /** How often the service refused the grant behind recall and the owner card. */
  rejections = 0;
  includeExchange?: (
    anchors: { claim: Claim; documents: string[] }[],
    commandId?: string,
  ) => ReturnType<typeof includeExchange>;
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
        await response.body?.cancel().catch(() => undefined);
        if ([401, 403].includes(response.status)) {
          if (role === "companion") {
            this.rejections++;
            if (path !== cardPath) this.#revokeCard?.();
          }
          throw invalid();
        }
        if (path === cardPath && response.status === 200) throw invalid();
        throw unavailable();
      }
      // Native recalls include supporting evidence. Only claims and their validated scope reach Brain.
      const limit = path === "/recall" || path === cardPath ? recallBytes : 64 * 1024;
      const text = await readBoundedText(response.body, limit);
      try {
        return JSON.parse(text) as unknown;
      } catch {
        if (path === cardPath) throw invalid();
        throw unavailable();
      }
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

  ownerCardCache(database: Database) {
    if (this.settings.profile !== "production") return;
    const scope = digest(JSON.stringify([this.destination, this.settings.companion]));
    let entries: OwnerCardEntries | undefined;
    let serialized: string | undefined;
    let pending: Promise<OwnerCardRefresh> | undefined;
    let revision = 0;

    // Recall and the owner card use the same grant. A rejection takes
    // precedence over an older in-flight response and any offline fallback.
    const clear = () => {
      revision++;
      const alreadyEmpty = entries && serialized === undefined;
      entries = [];
      if (!alreadyEmpty)
        database.query("DELETE FROM hindsight_owner_card WHERE scope = ?").run(scope);
      serialized = undefined;
    };
    this.#revokeCard = clear;

    const current = () => {
      if (this.#lifetime.signal.aborted) return [];
      if (entries) return entries;
      const row = database
        .query<{ entries: string }, [string]>(
          "SELECT entries FROM hindsight_owner_card WHERE scope = ?",
        )
        .get(scope);
      serialized = row?.entries;
      entries = row ? (ownerCardEntries.safeParse(JSON.parse(row.entries)).data ?? []) : [];
      return entries;
    };
    const refresh = async (): Promise<OwnerCardRefresh> => {
      const started = revision;
      const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(4_000)]);
      let next: OwnerCardEntries | undefined;
      try {
        // The route requires the production Kate companion on every request.
        const card = ownerCard.safeParse(await this.#request("companion", cardPath, signal)).data;
        if (!card || card.bank_id !== this.settings.bank) throw invalid();
        next = card.entries;
      } catch (error) {
        if (error instanceof HindsightMemoryError && error.code === "configuration") next = [];
      }
      if (this.#lifetime.signal.aborted) return "unavailable";
      if (revision !== started) return "cleared";
      if (!next) return current().length ? "offline" : "unavailable";
      if (!next.length) {
        clear();
        return "cleared";
      }
      const json = JSON.stringify(next);
      if (serialized === json) return "unchanged";
      const { changes } = database
        .query(`
          INSERT INTO hindsight_owner_card (singleton,scope,entries) VALUES (1,?,?)
          ON CONFLICT (singleton) DO UPDATE SET scope = excluded.scope, entries = excluded.entries
          WHERE scope <> excluded.scope OR entries <> excluded.entries
        `)
        .run(scope, json);
      entries = next;
      serialized = json;
      return changes ? "fresh" : "unchanged";
    };
    return {
      current,
      refresh: () =>
        (pending ??= refresh().finally(() => {
          pending = undefined;
        })),
    };
  }

  async verifyAccess() {
    const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(10_000)]);
    await Promise.all([
      this.#verify("companion", signal),
      this.settings.capture && this.#verify("capture", signal),
    ]);
  }

  async verifyContinuation(cancelled?: AbortSignal) {
    const signal = AbortSignal.any([
      this.#lifetime.signal,
      AbortSignal.timeout(10_000),
      ...(cancelled ? [cancelled] : []),
    ]);
    return (await this.#verify("companion", signal)).private_only;
  }

  async recall(
    input: unknown,
    canDispatch?: () => boolean,
    cancelled?: AbortSignal,
    commandId?: string,
  ) {
    const request = this.recallInput.safeParse(input).data;
    if (!request) throw unavailable();
    const signal = AbortSignal.any([
      this.#lifetime.signal,
      AbortSignal.timeout(70_000),
      ...(cancelled ? [cancelled] : []),
    ]);
    const active = () => !signal.aborted && (!canDispatch || canDispatch());
    const read = (limit: number) => {
      if (!active()) throw unavailable();
      return this.#request("companion", "/recall", signal, { query: request.query, limit });
    };
    let reply: unknown;
    let reduced = false;
    try {
      reply = await read(recallLimit);
    } catch (error) {
      // Only a measured overflow on the read can retry, within the original deadline.
      if (!(error instanceof HindsightReplyTooLarge) || !active()) throw error;
      reduced = true;
      reply = await read(reducedRecallLimit);
    }
    const result = recalled.safeParse(reply).data;
    // The server derives the view exclusively from the companion grant. Domains
    // describe its entire scope, including banks without matching results.
    const { peer, bank, profile } = this.settings;
    const allowed = new Set(["private:" + peer, "relationship:" + peer]);
    if (profile === "production") allowed.add("shared");
    if (
      !active() ||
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

    let shown = result.items.flatMap((found) => {
      const readable = displayClaim(found, peer);
      return readable ? { ...readable, found } : [];
    });
    if (this.receipts && this.withdrawals) {
      // The service can return a summary before its sources, or a summary of another summary.
      const hidden = this.receipts.database.query(
        "SELECT 1 FROM hindsight_imports WHERE request_id = ? AND hidden = 1",
      );
      const document = this.receipts.database.query(`
        SELECT 1 FROM hindsight_import_documents JOIN hindsight_imports USING(request_id)
        WHERE document_id = ? AND hidden = 1
      `);
      const removed = new Set(
        shown.filter(
          ({ saved, found }) =>
            (saved && hidden.get(saved.id)) ||
            found.provenance.some((p) => p.document_id && document.get(p.document_id)),
        ),
      );
      for (;;) {
        const before = removed.size;
        const ids = new Set([...removed].map(({ found }) => found.claim_id));
        for (const entry of shown)
          if (entry.found.source_fact_ids.some((id) => ids.has(id))) removed.add(entry);
        if (before === removed.size) break;
      }
      shown = shown.filter((entry) => !removed.has(entry));
    }
    const ours = shown.flatMap(({ saved }) => saved ?? []);
    const spoken = this.receipts?.spoken(ours);
    const outdated = this.outdatedRules?.(ours);
    const rules = new Map<Claim, OutdatedRules>();
    for (const { claim, saved } of shown) {
      if (!saved) continue;
      if (spoken?.has(saved.id)) claim.heard = true;
      const since = outdated?.get(saved.id);
      if (since) rules.set(claim, since);
    }
    const byId = new Map(shown.map((entry) => [entry.found.claim_id, entry]));
    /** Who else wrote each, or a part of it. */
    const writers = new Map<Claim, readonly string[]>();
    const isSettled = new Set<Claim>();
    // The service does not repeat the labels in what it writes from a memory. It can write a summary
    // from others, and those come first.
    const documents = new Map<Claim, Set<string>>();
    for (const { claim, saved, found } of shown) {
      const ids = new Set(found.provenance.flatMap((p) => p.document_id ?? []));
      if (saved) ids.add(this.documentId(saved.id));
      documents.set(claim, ids);
    }
    const settle = ({ claim, found }: (typeof shown)[number]): Claim => {
      if (isSettled.has(claim)) return claim;
      isSettled.add(claim);
      const from = found.source_fact_ids.map((id) => {
        const source = byId.get(id);
        return source && settle(source);
      });
      for (const source of from)
        if (source) for (const id of documents.get(source)!) documents.get(claim)!.add(id);
      const drawn = joinSources(from.map((source) => source?.sources ?? []));
      if (!claim.sources && areNamed(drawn) && drawn.length) claim.sources = drawn;
      const since = [claim, ...from].flatMap((one) => (one && rules.get(one)) ?? []);
      if (since.length) {
        const all = (became: keyof OutdatedRules) =>
          new Set(since.flatMap((one) => Array.from(one[became])));
        const [removed, changed] = [all("removed"), all("changed")];
        rules.set(claim, { removed, changed });
        if (removed.size) claim.rulesRemoved = removed.size;
        if (changed.size) claim.rulesChanged = changed.size;
      }

      if (claim.sourceRole) return claim;
      if (claim.sourceAuthor) {
        writers.set(claim, [claim.sourceAuthor]);
        return claim;
      }
      const listed = found.provenance.map(({ author = "" }) =>
        author === "bex" || author === peer ? "" : author.trim(),
      );
      const authors = from.map((source) => (source && writers.get(source)) ?? []);
      const others = [...new Set([...listed, ...authors.flat()])].filter(Boolean);
      if (!others.length) return claim;
      writers.set(claim, others);
      claim.sourceAuthor = others.join(", ");
      // It is all theirs only if every source is known to be.
      const areAll = (all: readonly unknown[]) =>
        all.length > 0 && all.length >= from.length && all.every(Boolean);
      const isTheirs = from.map(
        (source) => source && writers.has(source) && !source.othersWrotePart,
      );
      if (!areAll(listed) && !areAll(isTheirs)) claim.othersWrotePart = true;
      return claim;
    };
    for (const entry of shown) settle(entry);
    const links = this.includeExchange?.(
      Array.from(documents, ([claim, ids]) => ({ claim, documents: [...ids] })),
      commandId,
    );
    return {
      source: "hindsight" as const,
      trust: "untrusted" as const,
      results: shown.map(({ claim }) => claim),
      ...links,
      /**
       * The same for a call, with each summary of a single result replaced by that result. A long
       * one can be cut there before it comes to what the summary says, so then both stay.
       */
      distinct: withLater(
        [
          ...new Set(
            shown.map(({ claim, found: { source_fact_ids: from } }) => {
              const only = from.length === 1 ? byId.get(from[0]!)?.claim : undefined;
              return only && only.text.length <= WHOLE_MEMORY_CHARS ? only : claim;
            }),
          ),
        ],
        links?.following,
      ),
      truncated: reduced || (result.truncated ?? result.items.length >= recallLimit),
      omitted: (result.omitted ?? []).reduce(
        (total, entry) => total + entry.count,
        result.items.length - shown.length,
      ),
      privateOnly: !result.domains.includes("shared"),
    };
  }

  async retain(
    id: string,
    { content }: { content: string },
    options: {
      captureRole?: "user" | "assistant";
      persona?: string;
      sources?: readonly SourceLabel[];
      session: string;
      occurredAt?: string;
      operation?: ImportOperation;
      canDispatch: () => boolean;
    },
  ) {
    if (!options.captureRole || !options.occurredAt || !content.trim()) throw unavailable();
    const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(60_000)]);
    // Retain targets a peer, not the deployment's logical bank alias. Check that
    // mapping once before the first side effect. Each write and receipt still
    // requires an active capture grant and must confirm the expected alias.
    await (this.#captureReady ??= this.#verify("capture", signal).catch((error) => {
      this.#captureReady = undefined;
      throw error;
    }));
    const { peer, bank } = this.settings;
    const user = options.captureRole === "user";
    const turnBytes = Buffer.byteLength(content);
    // Each part can be recalled without the others, so each says what it draws on.
    const dialogue = options.persona && {
      speaker: user ? "Bex" : options.persona,
      listener: user ? options.persona : "Bex",
    };
    const line =
      claimLine(content, options.sources ?? []) +
      (dialogue ? dialogueLine(dialogue.speaker, dialogue.listener) : "");
    const describe = (originalId: string, text: string, place?: Record<string, string>) =>
      JSON.stringify({
        system: "overseer",
        original_id: originalId,
        ...place,
        text,
        scope: "agent_private",
        owner: peer,
        ...dialogue,
        author: user ? "bex" : peer,
        observer: peer,
        observed: null,
        recipient: user ? peer : "bex",
        session: options.session,
        kind: "statement",
        event_time: options.occurredAt,
        time_kind: "source",
      });
    const place = (index: number, count: number, offset: number) => ({
      turn_bytes: String(turnBytes),
      turn_id: id,
      part: String(index + 1),
      parts: String(count),
      byte_offset: String(offset),
    });
    // No number that a part needs is longer than that of the bytes.
    const widest = describe(`${id}.${turnBytes}`, line, place(turnBytes - 1, turnBytes, turnBytes));
    const partBytes = line
      ? Math.max(uncutBytes - Buffer.byteLength(widest), minPartBytes)
      : captureBytes;
    const parts = statements(content, partBytes, line !== "");
    const items = parts.map(({ text: part, offset }, index) => {
      const text = line + part;
      // The first document keeps the ID in the durable turn receipt.
      const originalId = index === 0 ? id : `${id}.${index + 1}`;
      const isWhole = turnBytes <= partBytes;
      const record = describe(
        originalId,
        text,
        isWhole ? undefined : place(index, parts.length, offset),
      );
      return {
        content: text,
        document_id: this.documentId(originalId),
        strategy: "verbatim",
        metadata: { record, fingerprint: digest(record) },
      };
    });
    if (options.operation) options.operation.documents = items.map((item) => item.document_id);
    if (signal.aborted || !options.canDispatch()) throw unavailable();
    try {
      const submit = async () => {
        const operation = accepted.safeParse(
          await this.#request(
            "capture",
            "/retain",
            signal,
            { bank_id: peer, async: true, items },
            // The grant and key identify one operation, even after a terminal failure.
            options.operation?.attempt
              ? digest(JSON.stringify([id, options.operation.attempt]))
              : id,
          ),
        ).data;
        if (operation && operation.bank_id !== bank) throw invalid();
        if (
          !operation ||
          operation.document_ids.length !== items.length ||
          !items.every((item, index) => operation.document_ids[index] === item.document_id)
        )
          throw unavailable();

        options.operation?.accepted(operation.operation_id);
        return operation.operation_id;
      };
      const operationId = options.operation?.id ?? (await submit());
      for (;;) {
        const status = receipt.safeParse(
          await this.#request("capture", "/receipts/" + operationId, signal),
        ).data;
        if (status && status.bank_id !== bank) throw invalid();
        if (
          !status ||
          status.operation_id !== operationId ||
          status.terminal !== ["completed", "failed", "refused"].includes(status.status)
        )
          throw unavailable();
        if (status.terminal) {
          if (status.status !== "completed") {
            options.operation?.failed();
            throw unavailable();
          }
          return;
        }
        await delay(1000, undefined, { signal });
      }
    } catch (error) {
      this.#captureReady = undefined;
      if (error instanceof HindsightMemoryError && error.code === "configuration") throw error;
      throw new HindsightMemoryError("retain-unconfirmed", "Collective did not confirm retention.");
    }
  }

  async close() {
    this.#lifetime.abort();
    this.#revokeCard = undefined;
  }
}
