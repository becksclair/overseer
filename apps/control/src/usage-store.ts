import type { AuxiliaryUsage, UsageOwner } from "@overseer/provider-openai";
import type { Database } from "bun:sqlite";
import { legChanged } from "./leg-changes.ts";
import {
  estimatedStandbySeconds,
  priceLlmUsage,
  priceVoiceUsage,
  PRICING_VERSION,
  type BillingMode,
  type UsageSurface,
} from "./usage-pricing.ts";

export type LlmSurface = Exclude<UsageSurface, "voice">;

export type UsageEventRecord = {
  id: number;
  voiceSessionId: string | null;
  threadId: string | null;
  surface: LlmSurface;
  provider: string;
  model: string;
  servedModel: string | null;
  providerSessionId: string | null;
  billingMode: BillingMode;
  pricingVersion: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number;
  stopReason: string | null;
  aborted: boolean;
  failed: boolean;
  createdAt: string;
};

export type VoiceCallUsageRecord = {
  voiceSessionId: string;
  providerSessionId: string;
  provider: string;
  model: string;
  pricingVersion: string;
  seconds: number;
  activeSeconds: number;
  pausedSeconds: number;
  videoActiveSeconds: number;
  costUsd: number;
  firstSeenAt: string;
  updatedAt: string;
};

export type RecordLlmUsageInput = {
  webSearchCalls?: number;
  logicalCallId?: string;
  requestId?: string;
  reportedCostUsd?: number;
  voiceSessionId?: string | null;
  threadId?: string | null;
  surface: LlmSurface;
  provider: string;
  model: string;
  servedModel?: string | null;
  serviceTier?: string | undefined;
  providerSessionId?: string | null;
  billingMode?: BillingMode;
  inputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  reasoningTokens?: number;
  totalTokens?: number;
  stopReason?: string | null;
  aborted?: boolean;
  failed?: boolean;
  createdAt?: string;
};

export type UpsertVoiceUsageInput = {
  logicalCallId?: string;
  reportedCostUsd?: number;
  voiceSessionId: string;
  providerSessionId: string;
  provider?: string;
  model?: string;
  seconds?: number;
  activeSeconds?: number;
  pausedSeconds?: number;
  videoActiveSeconds?: number;
  firstSeenAt?: string;
  updatedAt?: string;
};

export type RecordVoiceVideoSecondsInput = Omit<UpsertVoiceUsageInput, "videoActiveSeconds"> & {
  videoActiveSeconds: number;
};

type CostBasis = { reported: number; estimated: number; missing: number };

export type SurfaceUsageSummary = {
  costBasis: CostBasis;
  costUsd: number;
  calls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  subscriptionTokens: number;
};

export type ProviderModelUsageSummary = {
  costBasis: CostBasis;
  provider: string;
  model: string;
  billingMode: BillingMode;
  calls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
};

export type CallUsageRollup = {
  logicalCallId?: string;
  voiceSessionId: string;
  costBasis: CostBasis;
  totalCostUsd: number;
  voiceCostUsd: number;
  llmCostUsd: number;
  voice: {
    activeSeconds: number;
    pausedSeconds: number;
    videoActiveSeconds: number;
    totalSeconds: number;
    costUsd: number;
    providerSessionCount: number;
  };
  bySurface: Record<UsageSurface, SurfaceUsageSummary>;
  byProviderModel: ProviderModelUsageSummary[];
  totalTokens: number;
  cachedInputTokens: number;
  subscriptionTokens: number;
  updatedAt: string;
};

export type MonthlyBrainSurfaceSummary = SurfaceUsageSummary & {
  compactionCostUsd: number;
};

export type MonthlyUsageRollup = {
  month: string;
  pricingVersion: string;
  costBasis: CostBasis;
  totalCostUsd: number;
  apiCostUsd: number;
  voiceCostUsd: number;
  llmCostUsd: number;
  totalTokens: number;
  cachedInputTokens: number;
  subscriptionTokens: number;
  voiceActiveSeconds: number;
  voicePausedSeconds: number;
  voiceVideoActiveSeconds: number;
  callCount: number;
  surfaces: {
    voice: SurfaceUsageSummary;
    brain: MonthlyBrainSurfaceSummary;
    subagents: SurfaceUsageSummary;
    routines: SurfaceUsageSummary;
  };
  detailedSurfaces: Record<UsageSurface, SurfaceUsageSummary>;
  byProviderModel: ProviderModelUsageSummary[];
  availableMonths: string[];
};

type UsageEventRow = {
  id: number;
  voice_session_id: string | null;
  thread_id: string | null;
  surface: string;
  provider: string;
  model: string;
  served_model: string | null;
  provider_session_id: string | null;
  billing_mode: string;
  pricing_version: string;
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cost_usd: number;
  logical_call_id: string | null;
  reported_cost_usd: number | null;
  stop_reason: string | null;
  aborted: number;
  failed: number;
  created_at: string;
};

type VoiceCallUsageRow = {
  voice_session_id: string;
  provider_session_id: string;
  provider: string;
  model: string;
  pricing_version: string;
  seconds: number;
  active_seconds: number;
  paused_seconds: number;
  video_active_seconds: number;
  cost_usd: number;
  logical_call_id: string | null;
  reported_cost_usd: number | null;
  first_seen_at: string;
  updated_at: string;
};

/** Schema: durable unified LLM + voice usage ledger and versioned pricing snapshots. */
export function migrateUsageLedger(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      voice_session_id TEXT,
      thread_id TEXT,
      surface TEXT NOT NULL CHECK (surface IN ('brain', 'subagent', 'compaction', 'routine', 'ephemeral')),
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      served_model TEXT,
      provider_session_id TEXT,
      billing_mode TEXT NOT NULL CHECK (billing_mode IN ('api', 'subscription')),
      pricing_version TEXT NOT NULL,
      input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
      cached_input_tokens INTEGER NOT NULL CHECK (cached_input_tokens >= 0),
      cache_write_tokens INTEGER NOT NULL CHECK (cache_write_tokens >= 0),
      output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
      reasoning_tokens INTEGER NOT NULL CHECK (reasoning_tokens >= 0),
      total_tokens INTEGER NOT NULL CHECK (total_tokens >= 0),
      cost_usd REAL NOT NULL CHECK (cost_usd >= 0),
      stop_reason TEXT,
      aborted INTEGER NOT NULL DEFAULT 0 CHECK (aborted IN (0, 1)),
      failed INTEGER NOT NULL DEFAULT 0 CHECK (failed IN (0, 1)),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS usage_events_session_created ON usage_events (voice_session_id, created_at);
    CREATE INDEX IF NOT EXISTS usage_events_created ON usage_events (created_at);

    CREATE TABLE IF NOT EXISTS voice_call_usage (
      voice_session_id TEXT NOT NULL,
      provider_session_id TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'openai',
      model TEXT NOT NULL DEFAULT 'gpt-live-1.2',
      pricing_version TEXT NOT NULL,
      seconds REAL NOT NULL DEFAULT 0 CHECK (seconds >= 0),
      active_seconds REAL NOT NULL DEFAULT 0 CHECK (active_seconds >= 0),
      paused_seconds REAL NOT NULL DEFAULT 0 CHECK (paused_seconds >= 0),
      video_active_seconds REAL NOT NULL DEFAULT 0 CHECK (video_active_seconds >= 0),
      cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
      first_seen_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (voice_session_id, provider_session_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS voice_call_usage_updated ON voice_call_usage (updated_at);
    CREATE INDEX IF NOT EXISTS voice_call_usage_first_seen ON voice_call_usage (first_seen_at);
  `);

  for (const table of ["voice_call_usage", "usage_events"]) {
    const columns = new Set(
      database
        .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
        .all()
        .map((row) => row.name),
    );
    const add = (name: string, type: string) => {
      if (!columns.has(name)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    };
    add("logical_call_id", "TEXT");
    add("reported_cost_usd", "REAL CHECK (reported_cost_usd >= 0)");
    if (table === "voice_call_usage") {
      add("video_active_seconds", "REAL NOT NULL DEFAULT 0 CHECK (video_active_seconds >= 0)");
    } else {
      add("request_id", "TEXT");
    }
    database.exec(
      `CREATE INDEX IF NOT EXISTS ${table}_logical_call ON ${table} (voice_session_id, logical_call_id)`,
    );
  }
  database.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS usage_events_request ON usage_events (provider, request_id)",
  );
}

function validFee(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : null;
}

function emptyBasis(): CostBasis {
  return { reported: 0, estimated: 0, missing: 0 };
}

function addBasis(target: CostBasis, source: CostBasis) {
  target.reported += source.reported;
  target.estimated += source.estimated;
  target.missing += source.missing;
}

function basisFor(row: VoiceCallUsageRow | UsageEventRow): CostBasis {
  const basis = emptyBasis();
  if ("billing_mode" in row && row.billing_mode === "subscription") return basis;
  if (row.reported_cost_usd !== null) basis.reported++;
  else if (row.cost_usd > 0) basis.estimated++;
  else basis.missing++;
  if (
    "seconds" in row &&
    row.reported_cost_usd === null &&
    row.cost_usd > 0 &&
    (row.active_seconds + row.paused_seconds === 0 ||
      row.seconds > row.active_seconds + row.paused_seconds + 1e-8)
  )
    basis.missing++;
  return basis;
}

function clampCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function clampSeconds(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Number(value.toPrecision(15));
}

function emptySurfaceSummary(): SurfaceUsageSummary {
  return {
    costBasis: emptyBasis(),
    costUsd: 0,
    calls: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    subscriptionTokens: 0,
  };
}

function addEventToSummary(summary: SurfaceUsageSummary, row: UsageEventRow): void {
  summary.costUsd = roundUsd(summary.costUsd + row.cost_usd);
  addBasis(summary.costBasis, basisFor(row));
  summary.calls += 1;
  summary.inputTokens += row.input_tokens;
  summary.cachedInputTokens += row.cached_input_tokens;
  summary.outputTokens += row.output_tokens;
  summary.reasoningTokens += row.reasoning_tokens;
  summary.totalTokens += row.total_tokens;
  if (row.billing_mode === "subscription") {
    summary.subscriptionTokens += row.total_tokens;
  }
}

function addSurfaces(target: SurfaceUsageSummary, source: SurfaceUsageSummary): void {
  target.costUsd = roundUsd(target.costUsd + source.costUsd);
  addBasis(target.costBasis, source.costBasis);
  target.calls += source.calls;
  target.inputTokens += source.inputTokens;
  target.cachedInputTokens += source.cachedInputTokens;
  target.outputTokens += source.outputTokens;
  target.reasoningTokens += source.reasoningTokens;
  target.totalTokens += source.totalTokens;
  target.subscriptionTokens += source.subscriptionTokens;
}

function toEventRecord(row: UsageEventRow): UsageEventRecord {
  return {
    id: row.id,
    voiceSessionId: row.voice_session_id,
    threadId: row.thread_id,
    surface: row.surface as LlmSurface,
    provider: row.provider,
    model: row.model,
    servedModel: row.served_model,
    providerSessionId: row.provider_session_id,
    billingMode: row.billing_mode as BillingMode,
    pricingVersion: row.pricing_version,
    inputTokens: row.input_tokens,
    cachedInputTokens: row.cached_input_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    outputTokens: row.output_tokens,
    reasoningTokens: row.reasoning_tokens,
    totalTokens: row.total_tokens,
    costUsd: row.cost_usd,
    stopReason: row.stop_reason,
    aborted: row.aborted === 1,
    failed: row.failed === 1,
    createdAt: row.created_at,
  };
}

// GPT-Live can provide only cumulative seconds until a later active/standby split.
// Keep the provisional estimate out of the measured counters.
function estimatedActive(seconds: number, active: number, paused: number) {
  return active || paused ? active : seconds;
}

function toVoiceRecord(row: VoiceCallUsageRow): VoiceCallUsageRecord {
  return {
    voiceSessionId: row.voice_session_id,
    providerSessionId: row.provider_session_id,
    provider: row.provider,
    model: row.model,
    pricingVersion: row.pricing_version,
    seconds: row.seconds,
    activeSeconds: estimatedActive(row.seconds, row.active_seconds, row.paused_seconds),
    pausedSeconds: row.paused_seconds,
    videoActiveSeconds: row.video_active_seconds ?? 0,
    costUsd: row.cost_usd,
    firstSeenAt: row.first_seen_at,
    updatedAt: row.updated_at,
  };
}

function normalizeMonth(month: string): { start: string; end: string } {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(month)) {
    throw new Error(`Invalid month "${month}": expected YYYY-MM`);
  }
  const [yearText, monthText] = month.split("-");
  const year = Number(yearText);
  const monthIndex = Number(monthText) - 1;
  const startDate = new Date(Date.UTC(year, monthIndex, 1));
  const endDate = new Date(Date.UTC(year, monthIndex + 1, 1));
  return { start: startDate.toISOString(), end: endDate.toISOString() };
}

/** Resolve the owning voice session ID from a Brain thread ID, or null for non-call work. */
export function resolveUsageVoiceSessionId(
  threadId: string,
  lookupSubagentSession?: (agentId: string) => string | null | undefined,
): string | null {
  if (threadId.startsWith("subagent:")) {
    const agentId = threadId.slice("subagent:".length);
    return agentId ? (lookupSubagentSession?.(agentId) ?? null) : null;
  }
  const analysis = /^ephemeral:analysis-(.+)-\d+$/u.exec(threadId);
  if (analysis?.[1]) return analysis[1];
  const foreground = /^(?!routine:|ephemeral:|subagent:)(.+)\/\d+$/u.exec(threadId);
  return foreground?.[1] ?? null;
}

export class UsageStore {
  constructor(private readonly database: Database) {}

  recordAuxiliaryUsage(usage: AuxiliaryUsage, owner?: UsageOwner) {
    const logicalCallId =
      owner &&
      ("logicalCallId" in owner
        ? owner.logicalCallId
        : this.logicalCallForLeg(owner.voiceSessionId, owner.providerSessionId));
    this.recordLlmUsage({
      ...usage,
      surface: "ephemeral",
      logicalCallId,
      voiceSessionId: logicalCallId ? owner?.voiceSessionId : null,
    });
    return logicalCallId;
  }

  recordLlmUsage(input: RecordLlmUsageInput): UsageEventRecord {
    const inputTokens = clampCount(input.inputTokens);
    const cachedInputTokens = clampCount(input.cachedInputTokens);
    const cacheWriteTokens = clampCount(input.cacheWriteTokens);
    const outputTokens = clampCount(input.outputTokens);
    const reasoningTokens = clampCount(input.reasoningTokens);
    const componentTokens = inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens;
    const totalTokens = Math.max(clampCount(input.totalTokens), componentTokens);

    const priced = priceLlmUsage({
      webSearchCalls: input.webSearchCalls,
      provider: input.provider,
      model: input.model,
      serviceTier: input.serviceTier,
      billingMode: input.billingMode,
      inputTokens,
      cachedInputTokens,
      cacheWriteTokens,
      outputTokens,
    });

    const createdAt = input.createdAt ?? new Date().toISOString();
    const fee = priced.billingMode === "api" ? validFee(input.reportedCostUsd) : null;
    const row = this.database
      .query<UsageEventRow, (string | number | null)[]>(
        `INSERT INTO usage_events (
        voice_session_id, thread_id, surface, provider, model, served_model, provider_session_id,
        billing_mode, pricing_version, input_tokens, cached_input_tokens, cache_write_tokens,
        output_tokens, reasoning_tokens, total_tokens, cost_usd, stop_reason, aborted, failed,
        created_at, logical_call_id, request_id, reported_cost_usd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider, request_id) DO UPDATE SET
        voice_session_id = COALESCE(usage_events.voice_session_id, excluded.voice_session_id),
        logical_call_id = COALESCE(usage_events.logical_call_id, excluded.logical_call_id),
        reported_cost_usd = COALESCE(excluded.reported_cost_usd, usage_events.reported_cost_usd),
        cost_usd = COALESCE(excluded.reported_cost_usd, usage_events.reported_cost_usd,
          CASE WHEN excluded.total_tokens > 0 THEN excluded.cost_usd ELSE usage_events.cost_usd END),
        input_tokens = CASE WHEN excluded.total_tokens > 0 THEN excluded.input_tokens ELSE usage_events.input_tokens END,
        cached_input_tokens = CASE WHEN excluded.total_tokens > 0 THEN excluded.cached_input_tokens ELSE usage_events.cached_input_tokens END,
        cache_write_tokens = CASE WHEN excluded.total_tokens > 0 THEN excluded.cache_write_tokens ELSE usage_events.cache_write_tokens END,
        output_tokens = CASE WHEN excluded.total_tokens > 0 THEN excluded.output_tokens ELSE usage_events.output_tokens END,
        reasoning_tokens = CASE WHEN excluded.total_tokens > 0 THEN excluded.reasoning_tokens ELSE usage_events.reasoning_tokens END,
        total_tokens = CASE WHEN excluded.total_tokens > 0 THEN excluded.total_tokens ELSE usage_events.total_tokens END
      RETURNING *`,
      )
      .get(
        input.voiceSessionId ?? null,
        input.threadId ?? null,
        input.surface,
        input.provider,
        input.model,
        input.servedModel ?? null,
        input.providerSessionId ?? null,
        priced.billingMode,
        priced.pricingVersion,
        inputTokens,
        cachedInputTokens,
        cacheWriteTokens,
        outputTokens,
        reasoningTokens,
        totalTokens,
        fee ?? priced.costUsd,
        input.stopReason ?? null,
        input.aborted ? 1 : 0,
        input.failed ? 1 : 0,
        createdAt,
        input.logicalCallId ?? null,
        input.requestId || null,
        fee,
      );
    if (!row) throw new Error("Failed to read recorded usage event");
    return toEventRecord(row);
  }

  recordVoiceVideoSeconds(input: RecordVoiceVideoSecondsInput): VoiceCallUsageRecord {
    return this.upsertVoiceUsage(input);
  }

  upsertVoiceUsage(input: UpsertVoiceUsageInput): VoiceCallUsageRecord {
    const now = new Date().toISOString();
    const suppliedPaused = clampSeconds(input.pausedSeconds);
    const suppliedActive = clampSeconds(input.activeSeconds);
    const suppliedSeconds = clampSeconds(
      input.seconds !== undefined && Number.isFinite(input.seconds)
        ? input.seconds
        : suppliedActive + suppliedPaused,
    );
    const suppliedVideo = clampSeconds(input.videoActiveSeconds);

    const record = this.database.transaction(() => {
      const existing = this.database
        .query<VoiceCallUsageRow, [string, string]>(
          "SELECT * FROM voice_call_usage WHERE voice_session_id = ? AND provider_session_id = ?",
        )
        .get(input.voiceSessionId, input.providerSessionId);

      const activeSeconds = Math.max(existing?.active_seconds ?? 0, suppliedActive);
      const pausedSeconds = Math.max(existing?.paused_seconds ?? 0, suppliedPaused);
      const videoActiveSeconds = Math.max(existing?.video_active_seconds ?? 0, suppliedVideo);
      const seconds = Math.max(existing?.seconds ?? 0, suppliedSeconds);
      const provider = input.provider ?? existing?.provider ?? "openai";
      const model = input.model ?? existing?.model ?? "gpt-live-1.2";
      const priced = priceVoiceUsage({
        provider,
        model,
        activeSeconds: Math.max(seconds - pausedSeconds, activeSeconds),
        pausedSeconds,
        videoActiveSeconds,
      });
      const fee = validFee(input.reportedCostUsd) ?? existing?.reported_cost_usd ?? null;
      const firstSeenAt = existing
        ? input.firstSeenAt && input.firstSeenAt < existing.first_seen_at
          ? input.firstSeenAt
          : existing.first_seen_at
        : (input.firstSeenAt ?? input.updatedAt ?? now);
      const computedUpdatedAt = input.updatedAt ?? now;
      const updatedAt =
        existing && existing.updated_at > computedUpdatedAt
          ? existing.updated_at
          : computedUpdatedAt;

      this.database.run(
        `INSERT INTO voice_call_usage (
          voice_session_id, provider_session_id, provider, model, pricing_version, seconds,
          active_seconds, paused_seconds, video_active_seconds, cost_usd, first_seen_at, updated_at, logical_call_id, reported_cost_usd
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(voice_session_id, provider_session_id) DO UPDATE SET
          logical_call_id = COALESCE(voice_call_usage.logical_call_id, excluded.logical_call_id),
          reported_cost_usd = excluded.reported_cost_usd,
          provider = excluded.provider,
          model = excluded.model,
          pricing_version = excluded.pricing_version,
          seconds = excluded.seconds,
          active_seconds = excluded.active_seconds,
          paused_seconds = excluded.paused_seconds,
          video_active_seconds = excluded.video_active_seconds,
          cost_usd = excluded.cost_usd,
          first_seen_at = excluded.first_seen_at,
          updated_at = excluded.updated_at`,
        [
          input.voiceSessionId,
          input.providerSessionId,
          provider,
          model,
          priced.pricingVersion,
          seconds,
          activeSeconds,
          pausedSeconds,
          videoActiveSeconds,
          fee ?? priced.costUsd,
          firstSeenAt,
          updatedAt,
          input.logicalCallId ?? null,
          fee,
        ],
      );

      if (input.logicalCallId && !existing?.logical_call_id)
        legChanged(this.database, input.voiceSessionId, { connection: input.providerSessionId });

      const row = this.database
        .query<VoiceCallUsageRow, [string, string]>(
          "SELECT * FROM voice_call_usage WHERE voice_session_id = ? AND provider_session_id = ?",
        )
        .get(input.voiceSessionId, input.providerSessionId);
      if (!row) throw new Error("Failed to read upserted voice usage");
      return toVoiceRecord(row);
    })();

    return record;
  }

  logicalCallForLeg(voiceSessionId: string, providerSessionId: string): string | undefined {
    return (
      this.database
        .query<{ logical_call_id: string | null }, [string, string]>(
          "SELECT logical_call_id FROM voice_call_usage WHERE voice_session_id = ? AND provider_session_id = ?",
        )
        .get(voiceSessionId, providerSessionId)?.logical_call_id ?? undefined
    );
  }

  callRollup(voiceSessionId: string, logicalCallId?: string): CallUsageRollup {
    const filter = logicalCallId === undefined ? "" : " AND logical_call_id = ?";
    const args = logicalCallId === undefined ? [voiceSessionId] : [voiceSessionId, logicalCallId];
    const voiceRows = this.database
      .query<VoiceCallUsageRow, string[]>(
        `SELECT * FROM voice_call_usage WHERE voice_session_id = ?${filter} ORDER BY first_seen_at ASC`,
      )
      .all(...args);
    const eventRows = this.database
      .query<UsageEventRow, string[]>(
        `SELECT * FROM usage_events WHERE voice_session_id = ?${filter} ORDER BY created_at ASC, id ASC`,
      )
      .all(...args);

    const summary = this.#summarize(voiceRows, eventRows);
    if (logicalCallId && !voiceRows.length) {
      summary.costBasis.missing++;
      summary.bySurface.voice.costBasis.missing++;
    }
    return { voiceSessionId, logicalCallId, ...summary };
  }

  #summarize(voiceRows: VoiceCallUsageRow[], eventRows: UsageEventRow[]) {
    const bySurface: Record<UsageSurface, SurfaceUsageSummary> = {
      voice: emptySurfaceSummary(),
      brain: emptySurfaceSummary(),
      subagent: emptySurfaceSummary(),
      compaction: emptySurfaceSummary(),
      routine: emptySurfaceSummary(),
      ephemeral: emptySurfaceSummary(),
    };

    let voiceActiveSeconds = 0;
    let voicePausedSeconds = 0;
    let voiceVideoActiveSeconds = 0;
    let voiceTotalSeconds = 0;
    let voiceCostUsd = 0;
    let latestAt = "";

    for (const row of voiceRows) {
      voiceActiveSeconds += estimatedActive(row.seconds, row.active_seconds, row.paused_seconds);
      const standby = estimatedStandbySeconds(row.provider, row.model, row.paused_seconds);
      voicePausedSeconds += standby;
      voiceVideoActiveSeconds += row.video_active_seconds ?? 0;
      voiceTotalSeconds += Math.max(row.seconds - row.paused_seconds, row.active_seconds) + standby;
      voiceCostUsd = roundUsd(voiceCostUsd + row.cost_usd);
      if (row.updated_at > latestAt) latestAt = row.updated_at;
      addBasis(bySurface.voice.costBasis, basisFor(row));
      bySurface.voice.calls += 1;
      bySurface.voice.costUsd = roundUsd(bySurface.voice.costUsd + row.cost_usd);
    }
    voiceActiveSeconds = Math.round(voiceActiveSeconds * 1e8) / 1e8;
    voicePausedSeconds = Math.round(voicePausedSeconds * 1e8) / 1e8;
    voiceVideoActiveSeconds = Math.round(voiceVideoActiveSeconds * 1e8) / 1e8;
    voiceTotalSeconds = Math.round(voiceTotalSeconds * 1e8) / 1e8;

    let llmCostUsd = 0;
    const modelMap = new Map<string, ProviderModelUsageSummary>();

    const addModelUsage = (
      provider: string,
      model: string,
      billingMode: BillingMode,
      row: {
        costBasis: CostBasis;
        inputTokens: number;
        cachedInputTokens: number;
        outputTokens: number;
        totalTokens: number;
        costUsd: number;
      },
    ) => {
      const key = `${provider}\u0000${model}\u0000${billingMode}`;
      const existing = modelMap.get(key);
      if (existing) {
        addBasis(existing.costBasis, row.costBasis);
        existing.calls += 1;
        existing.inputTokens += row.inputTokens;
        existing.cachedInputTokens += row.cachedInputTokens;
        existing.outputTokens += row.outputTokens;
        existing.totalTokens += row.totalTokens;
        existing.costUsd = roundUsd(existing.costUsd + row.costUsd);
      } else {
        modelMap.set(key, {
          provider,
          model,
          billingMode,
          calls: 1,
          costBasis: row.costBasis,
          inputTokens: row.inputTokens,
          cachedInputTokens: row.cachedInputTokens,
          outputTokens: row.outputTokens,
          totalTokens: row.totalTokens,
          costUsd: roundUsd(row.costUsd),
        });
      }
    };

    for (const row of voiceRows) {
      addModelUsage(row.provider, row.model, "api", {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: row.cost_usd,
        costBasis: basisFor(row),
      });
    }

    for (const row of eventRows) {
      llmCostUsd = roundUsd(llmCostUsd + row.cost_usd);
      const surface = row.surface as LlmSurface;
      addEventToSummary(bySurface[surface], row);
      addModelUsage(row.provider, row.model, row.billing_mode as BillingMode, {
        inputTokens: row.input_tokens,
        cachedInputTokens: row.cached_input_tokens,
        outputTokens: row.output_tokens,
        totalTokens: row.total_tokens,
        costUsd: row.cost_usd,
        costBasis: basisFor(row),
      });
      if (row.created_at > latestAt) latestAt = row.created_at;
    }

    const costBasis = emptyBasis();
    let totalTokens = 0;
    let cachedInputTokens = 0;
    let subscriptionTokens = 0;
    for (const summary of Object.values(bySurface)) {
      addBasis(costBasis, summary.costBasis);
      totalTokens += summary.totalTokens;
      cachedInputTokens += summary.cachedInputTokens;
      subscriptionTokens += summary.subscriptionTokens;
    }

    const byProviderModel = [...modelMap.values()].toSorted(
      (a, b) =>
        b.costUsd - a.costUsd ||
        b.totalTokens - a.totalTokens ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model),
    );

    return {
      costBasis,
      totalCostUsd: roundUsd(voiceCostUsd + llmCostUsd),
      voiceCostUsd,
      llmCostUsd,
      voice: {
        activeSeconds: voiceActiveSeconds,
        pausedSeconds: voicePausedSeconds,
        videoActiveSeconds: voiceVideoActiveSeconds,
        totalSeconds: voiceTotalSeconds,
        costUsd: voiceCostUsd,
        providerSessionCount: voiceRows.length,
      },
      bySurface,
      byProviderModel,
      totalTokens,
      cachedInputTokens,
      subscriptionTokens,
      updatedAt: latestAt || new Date().toISOString(),
    };
  }

  listMonths(): string[] {
    const rows = this.database
      .query<{ month: string }, []>(
        `SELECT DISTINCT month FROM (
          SELECT substr(created_at, 1, 7) AS month FROM usage_events
          UNION
          SELECT substr(first_seen_at, 1, 7) AS month FROM voice_call_usage
        ) WHERE month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'
        ORDER BY month DESC`,
      )
      .all();
    return rows.map((row) => row.month).filter((month) => /^\d{4}-\d{2}$/u.test(month));
  }

  monthlyRollup(month: string): MonthlyUsageRollup {
    const { start, end } = normalizeMonth(month);
    const eventRows = this.database
      .query<UsageEventRow, [string, string]>(
        "SELECT * FROM usage_events WHERE created_at >= ? AND created_at < ? ORDER BY created_at ASC, id ASC",
      )
      .all(start, end);
    const voiceRows = this.database
      .query<VoiceCallUsageRow, [string, string]>(
        "SELECT * FROM voice_call_usage WHERE first_seen_at >= ? AND first_seen_at < ? ORDER BY first_seen_at ASC",
      )
      .all(start, end);

    const summary = this.#summarize(voiceRows, eventRows);
    const detailedSurfaces = summary.bySurface;
    const voiceSessions = new Set(
      voiceRows.map((row) => JSON.stringify([row.voice_session_id, row.logical_call_id])),
    );

    const brain: MonthlyBrainSurfaceSummary = {
      ...emptySurfaceSummary(),
      compactionCostUsd: detailedSurfaces.compaction.costUsd,
    };
    addSurfaces(brain, detailedSurfaces.brain);
    addSurfaces(brain, detailedSurfaces.compaction);
    addSurfaces(brain, detailedSurfaces.ephemeral);
    brain.compactionCostUsd = detailedSurfaces.compaction.costUsd;

    const surfaces = {
      voice: { ...detailedSurfaces.voice },
      brain,
      subagents: { ...detailedSurfaces.subagent },
      routines: { ...detailedSurfaces.routine },
    };

    const availableMonths = this.listMonths();
    if (!availableMonths.includes(month)) availableMonths.push(month);
    const sortedAvailableMonths = availableMonths.toSorted((a, b) => (a < b ? 1 : a > b ? -1 : 0));

    return {
      month,
      pricingVersion: PRICING_VERSION,
      costBasis: summary.costBasis,
      totalCostUsd: summary.totalCostUsd,
      apiCostUsd: summary.llmCostUsd,
      voiceCostUsd: summary.voiceCostUsd,
      llmCostUsd: summary.llmCostUsd,
      totalTokens: summary.totalTokens,
      cachedInputTokens: summary.cachedInputTokens,
      subscriptionTokens: summary.subscriptionTokens,
      voiceActiveSeconds: summary.voice.activeSeconds,
      voicePausedSeconds: summary.voice.pausedSeconds,
      voiceVideoActiveSeconds: summary.voice.videoActiveSeconds,
      callCount: voiceSessions.size,
      surfaces,
      detailedSurfaces,
      byProviderModel: summary.byProviderModel,
      availableMonths: sortedAvailableMonths,
    };
  }
}
