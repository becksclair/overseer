import type { Database } from "bun:sqlite";
import type { BrainUsageEvent } from "@overseer/brain-operator";
import type {
  OperatorModelSelection,
  OperatorUnavailableReason,
} from "@overseer/operator-contract";
import {
  notPlaced,
  type BusinessCallChoice,
  type WorkerProfileSettingsStore,
} from "./worker-profiles.ts";

const signIn = "Signing in to its provider again, or replacing its key, would fix it. ";
const fixes: Record<OperatorUnavailableReason, string> = {
  "credential-missing": signIn,
  "credential-expired": signIn,
  "credential-invalid": signIn,
  unreachable: "The provider did not answer, so trying again later may work. ",
};

export type BusinessCallRecord = {
  errandId: string | null;
  requested: { provider: string; model: string; effort: string | null; tier: string | null };
  /** What the provider named in its answers. Several values mean that it changed during the call. */
  reported: { models: string[]; efforts: string[]; tiers: string[] };
};
type Row = {
  errand_id: string | null;
  model_json: string;
  reported_json: string;
};
type Reported = BusinessCallRecord["reported"];

const option = ({ options }: OperatorModelSelection, name: string) => {
  const value = options.find(({ id }) => id === name)?.value;
  return typeof value === "string" ? value : null;
};

const add = (values: string[], value?: string) =>
  value === undefined || values.includes(value) ? values : [...values, value];

function toRecord({ errand_id, model_json, reported_json }: Row): BusinessCallRecord {
  const model = JSON.parse(model_json) as OperatorModelSelection;
  return {
    errandId: errand_id,
    requested: {
      provider: model.instanceId,
      model: model.model,
      effort: option(model, "reasoningEffort"),
      tier: option(model, "serviceTier"),
    },
    reported: JSON.parse(reported_json) as Reported,
  };
}

/** Every recorded call in a ledger that may be open for reading only, or older than the table. */
export function businessCallRecords(database: Database): BusinessCallRecord[] {
  const kept = database
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'business_call_models'")
    .get();
  return kept
    ? database
        .query<Row, []>(
          "SELECT errand_id, model_json, reported_json FROM business_call_models ORDER BY started_at",
        )
        .all()
        .map(toRecord)
    : [];
}

/**
 * The model each call to a business runs on. It is read from Settings once, before the call is
 * placed, and kept for that phone session, so neither a reconnect nor a restart nor a change in
 * Settings moves a call that has started. Kate's own Brain never reads it.
 */
export class BusinessCallModels {
  #ready = false;

  constructor(
    private readonly database: Database,
    private readonly profiles: Pick<WorkerProfileSettingsStore, "businessCall">,
    /** Why the model's provider would take no request now, such as an expired sign-in. */
    private readonly unavailable: (
      model: OperatorModelSelection,
    ) => Promise<OperatorUnavailableReason | undefined> = async () => undefined,
  ) {}

  /** Created on first use, so an earlier build can still open the ledger. */
  #db() {
    if (!this.#ready) {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS business_call_models (
          session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
          errand_id TEXT,
          model_json TEXT NOT NULL,
          reported_json TEXT NOT NULL,
          started_at TEXT NOT NULL
        ) STRICT;
      `);
      this.#ready = true;
    }
    return this.database;
  }

  #row(sessionId: string) {
    return this.#db()
      .query<Row, [string]>(
        "SELECT errand_id, model_json, reported_json FROM business_call_models WHERE session_id = ?",
      )
      .get(sessionId);
  }

  /** What a call placed now would run on, or why it cannot be placed. */
  async resolve(): Promise<BusinessCallChoice> {
    const chosen = this.profiles.businessCall();
    if ("refused" in chosen) return chosen;
    const reason = await this.unavailable(chosen.model);
    return reason
      ? { refused: notPlaced(`${chosen.model.model} is unavailable (${reason}).`, fixes[reason]) }
      : chosen;
  }

  /** Keeps the model for a phone session. The first one stands for the whole call. */
  start(sessionId: string, model: OperatorModelSelection, errandId?: string): void {
    const reported: Reported = { models: [], efforts: [], tiers: [] };
    this.#db().run(
      `INSERT INTO business_call_models (session_id, errand_id, model_json, reported_json, started_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT (session_id) DO NOTHING`,
      [
        sessionId,
        errandId ?? null,
        JSON.stringify(model),
        JSON.stringify(reported),
        new Date().toISOString(),
      ],
    );
  }

  /** The model this session is held to, if it is a call to a business. */
  model(sessionId: string): OperatorModelSelection | undefined {
    const row = this.#row(sessionId);
    return row ? (JSON.parse(row.model_json) as OperatorModelSelection) : undefined;
  }

  record(sessionId: string): BusinessCallRecord | undefined {
    const row = this.#row(sessionId);
    return row ? toRecord(row) : undefined;
  }

  note(
    sessionId: string,
    event: Pick<
      BrainUsageEvent,
      "surface" | "reportedModel" | "reportedEffort" | "reportedServiceTier"
    >,
  ): void {
    const known = event.surface === "brain" ? this.record(sessionId)?.reported : undefined;
    if (!known) return;
    const reported: Reported = {
      models: add(known.models, event.reportedModel),
      efforts: add(known.efforts, event.reportedEffort),
      tiers: add(known.tiers, event.reportedServiceTier),
    };
    this.#db().run("UPDATE business_call_models SET reported_json = ? WHERE session_id = ?", [
      JSON.stringify(reported),
      sessionId,
    ]);
  }
}
