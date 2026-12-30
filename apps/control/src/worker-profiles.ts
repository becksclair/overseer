import type { Database } from "bun:sqlite";
import { ANTHROPIC_PROVIDER, BRAIN_PROVIDER, FOREGROUND_PROVIDER } from "@overseer/brain-operator";
import {
  FIREWORKS_BRAIN_MODEL,
  type BrainSpeed,
  type OperatorModelSelection,
  type OperatorUnavailableReason,
} from "@overseer/operator-contract";
import {
  workerProfileSettingsSchema,
  type BrainChoice,
  type WorkerModelChoice,
  type WorkerProfile,
  type WorkerProfiles,
  type WorkerProfileSettings,
} from "@overseer/protocol";
import type { WorkerResultStore } from "./worker-results.ts";

/** What Kate may choose for a worker. The business-call profile runs calls, never a worker. */
export const SPAWN_PROFILE_IDS = ["everyday", "investigator", "optimizer"] as const;
export type SpawnProfileId = (typeof SPAWN_PROFILE_IDS)[number];

export const DEFAULT_WORKER_PROFILES: WorkerProfileSettings = {
  revision: 0,
  monthlyLimitUsd: null,
  profiles: [
    {
      id: "everyday",
      description:
        "Bulky reading, searching, sorting and extracting, where the records state the answer.",
      provider: FOREGROUND_PROVIDER,
      model: FIREWORKS_BRAIN_MODEL,
      effort: "low",
      fast: false,
    },
    {
      id: "investigator",
      description:
        "Reconciling sources that disagree, change over time or leave gaps. Not for choosing the best combination under several limits: in tests GPT-6.1 Terra Medium gave the same wrong optimum twice and was confident both times, so it will not say when a job is beyond it.",
      provider: BRAIN_PROVIDER,
      model: "gpt-6.1-terra",
      effort: "medium",
      fast: true,
    },
    {
      id: "optimizer",
      description:
        "Choosing the best plan or combination under several limits at once, where a near miss looks right. Pick it from the start for such a job, because another worker may not notice that it needs handing over.",
      provider: ANTHROPIC_PROVIDER,
      model: "claude-sonnet-5-6",
      effort: "medium",
      fast: false,
    },
    {
      id: "business-calls",
      description: "Calls that Kate places to a business, for that call only.",
      provider: BRAIN_PROVIDER,
      model: "gpt-6.1-terra",
      effort: "low",
      fast: true,
    },
  ],
};

export type ResolvedProfile = {
  profile: SpawnProfileId;
  model: OperatorModelSelection;
  requestedTier?: "priority";
};

/** The model for one call to a business, or why that call is not placed. */
export type BusinessCallChoice =
  | { model: OperatorModelSelection }
  | { refused: string; because: ModelRefusal };

/** `refused` is for a model. The owner is told the same in their language, from this. */
export type ModelRefusal = {
  model: string;
  why: "no-access" | "no-effort" | "no-fast-tier" | OperatorUnavailableReason;
  effort?: string;
};

export const notPlaced = (reason: string) =>
  `No call was placed, because the model for business calls cannot run. ${reason} The owner can choose another model in Settings, under Worker models.`;

/** Why a model's provider would take no request now, such as an expired sign-in. */
export type ModelAvailability = (
  model: OperatorModelSelection,
) => Promise<OperatorUnavailableReason | undefined>;

const signIn = "Signing in to its provider again, or replacing its key, would fix it.";
const fixes: Record<OperatorUnavailableReason, string> = {
  "credential-missing": signIn,
  "credential-expired": signIn,
  "credential-invalid": signIn,
  unreachable: "The provider did not answer, so trying again later may work.",
};

export const modelUnavailable = (
  { model }: OperatorModelSelection,
  reason: OperatorUnavailableReason,
) => refusalText({ model, why: reason });

function modelChoice({ provider, model, model_label, effort, speeds }: BrainChoice) {
  return {
    provider,
    model,
    label: model_label,
    billing: provider === BRAIN_PROVIDER ? "subscription" : "api",
    efforts: (effort?.values ?? []).filter((value) => typeof value === "string"),
    // Only the ChatGPT route takes a tier for one worker. Fireworks sets its speed for each model.
    fast: provider === BRAIN_PROVIDER && speeds.some(({ id }) => id === "priority"),
  } satisfies WorkerModelChoice;
}

const dollars = (usd: number) => `$${usd.toFixed(2)}`;

/** The owner's saved choice of model for each kind of work, and whether each can run now. */
export class WorkerProfileSettingsStore {
  #ready = false;

  constructor(
    private readonly database: Database,
    private readonly results: Pick<WorkerResultStore, "spentUsd">,
    private readonly brainChoices: () => readonly BrainChoice[],
    /** The speed the owner's own chats on a Fireworks model ask for now. */
    private readonly brainSpeed: (model: string) => BrainSpeed | undefined = () => undefined,
  ) {}

  /** Created on first use, as the worker runs are. */
  #db() {
    if (!this.#ready) {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS worker_profile_settings (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          revision INTEGER NOT NULL,
          settings_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
      `);
      this.#ready = true;
    }
    return this.database;
  }

  settings(): WorkerProfileSettings {
    const row = this.#db()
      .query<{ settings_json: string }, []>("SELECT settings_json FROM worker_profile_settings")
      .get();
    return row
      ? workerProfileSettingsSchema.parse(JSON.parse(row.settings_json))
      : DEFAULT_WORKER_PROFILES;
  }

  choices(): WorkerModelChoice[] {
    return this.brainChoices().map(modelChoice);
  }

  snapshot(): WorkerProfiles {
    return { ...this.settings(), spentUsd: this.results.spentUsd(), choices: this.choices() };
  }

  /** Saves a change made from the current revision. A changed profile must be able to run. */
  change(next: WorkerProfileSettings): WorkerProfiles {
    const choices = this.choices();
    this.#db().transaction(() => {
      const current = this.settings();
      if (next.revision !== current.revision)
        throw Object.assign(new Error("Worker profiles changed on another device"), {
          code: "revision_conflict",
        });
      for (const [at, profile] of next.profiles.entries()) {
        const { provider, model, effort, fast } = current.profiles[at]!;
        const same =
          profile.provider === provider &&
          profile.model === model &&
          profile.effort === effort &&
          profile.fast === fast;
        const refused = same ? undefined : unavailable(profile, choices);
        if (refused) throw new Error(refused);
      }
      const saved = { ...next, revision: current.revision + 1 };
      this.database.run(
        `INSERT INTO worker_profile_settings (singleton, revision, settings_json, updated_at)
         VALUES (1, ?, ?, ?) ON CONFLICT (singleton) DO UPDATE SET
           revision = excluded.revision, settings_json = excluded.settings_json,
           updated_at = excluded.updated_at`,
        [saved.revision, JSON.stringify(saved), new Date().toISOString()],
      );
    })();
    return this.snapshot();
  }

  /** The model for a new worker, or why the profile cannot run. Nothing is tried in its place. */
  resolve(id: SpawnProfileId): ResolvedProfile | { refused: string } {
    const profile = this.settings().profiles.find((entry) => entry.id === id)!;
    const refused = unavailable(profile, this.choices()) ?? this.#overLimit(profile.provider);
    if (refused) return { refused: `Profile "${id}" cannot run. ${refused}` };
    const { provider, model, effort, fast } = profile;
    return {
      profile: id,
      model: {
        instanceId: provider,
        model,
        options: [
          { id: "reasoningEffort", value: effort },
          ...(fast ? [{ id: "serviceTier", value: "priority" }] : []),
        ],
      },
      ...(fast && { requestedTier: "priority" as const }),
    };
  }

  /**
   * The model for a call to a business placed now, or why it cannot be placed. The speed is always
   * named where the provider has one, so a later change in Settings cannot reach a started call.
   * The monthly limit covers workers only and does not stop a call.
   */
  businessCall(): BusinessCallChoice {
    const profile = this.settings().profiles.find(({ id }) => id === "business-calls")!;
    const because = refusal(profile, this.choices());
    if (because) return { refused: notPlaced(refusalText(because)), because };
    const { provider, model, effort, fast } = profile;
    const speed =
      provider === BRAIN_PROVIDER
        ? fast
          ? "priority"
          : "standard"
        : provider === FOREGROUND_PROVIDER
          ? (this.brainSpeed(model) ?? "ultrafast")
          : undefined;
    return {
      model: {
        instanceId: provider,
        model,
        options: [
          { id: "reasoningEffort", value: effort },
          ...(speed ? [{ id: "serviceTier", value: speed }] : []),
        ],
      },
    };
  }

  /** Why a worker that already runs on `model` may not take another turn. */
  refuses({ instanceId, model }: OperatorModelSelection): string | undefined {
    const known = this.choices().some(
      (choice) => choice.provider === instanceId && choice.model === model,
    );
    return known ? this.#overLimit(instanceId) : `This daemon has no access to ${model} now.`;
  }

  /** One line for each profile Kate may choose, with what it runs on and whether it can. */
  menu(): string {
    const { profiles } = this.settings();
    const choices = this.choices();
    return SPAWN_PROFILE_IDS.map((id) => {
      const profile = profiles.find((entry) => entry.id === id)!;
      const choice = find(profile, choices);
      const refused = unavailable(profile, choices) ?? this.#overLimit(profile.provider);
      const runs = `${choice?.label ?? profile.model}, ${profile.effort}, ${
        choice?.billing === "subscription" ? "on the subscription" : "billed by use"
      }`;
      return `- ${id} (${refused ? "unavailable now" : runs}): ${profile.description}`;
    }).join("\n");
  }

  #overLimit(provider: string): string | undefined {
    const { monthlyLimitUsd } = this.settings();
    if (monthlyLimitUsd === null || provider === BRAIN_PROVIDER) return;
    const spent = this.results.spentUsd();
    if (spent >= monthlyLimitUsd)
      return `Workers have used ${dollars(spent)} of the owner's ${dollars(monthlyLimitUsd)} limit this month.`;
  }
}

function find(
  { provider, model }: Pick<WorkerProfile, "provider" | "model">,
  choices: readonly WorkerModelChoice[],
) {
  return choices.find((choice) => choice.provider === provider && choice.model === model);
}

function refusal(
  profile: WorkerProfile,
  choices: readonly WorkerModelChoice[],
): ModelRefusal | undefined {
  const { model, effort, fast } = profile;
  const choice = find(profile, choices);
  if (!choice) return { model, why: "no-access" };
  if (!choice.efforts.includes(effort)) return { model: choice.label, why: "no-effort", effort };
  if (fast && !choice.fast) return { model: choice.label, why: "no-fast-tier" };
}

function refusalText({ model, why, effort }: ModelRefusal) {
  if (why === "no-access") return `This daemon has no access to ${model} now.`;
  if (why === "no-effort") return `${model} has no "${effort}" effort.`;
  if (why === "no-fast-tier") return `${model} takes no request for the fast tier.`;
  return `${model} is unavailable (${why}). ${fixes[why]}`;
}

function unavailable(profile: WorkerProfile, choices: readonly WorkerModelChoice[]) {
  const because = refusal(profile, choices);
  return because && refusalText(because);
}
