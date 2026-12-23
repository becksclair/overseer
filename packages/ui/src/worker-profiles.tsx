import {
  workerProfilesSchema,
  type WorkerModelChoice,
  type WorkerProfile,
  type WorkerProfileId,
  type WorkerProfiles,
  type WorkerProfileSettings,
} from "@overseer/protocol";
import { ChevronLeft } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "./button.tsx";

export type WorkerProfilesApi = {
  read(): Promise<unknown>;
  save(settings: WorkerProfileSettings): Promise<unknown>;
};

const names: Record<WorkerProfileId, string> = {
  everyday: "Everyday work",
  investigator: "Investigations",
  optimizer: "Complex optimization",
  "business-calls": "Business calls",
};

const modelKey = ({ provider, model }: Pick<WorkerProfile, "provider" | "model">) =>
  `${provider} ${model}`;

/** The Claude route takes only an API key, so a Claude subscription never pays for it. */
function payment({ provider, billing }: WorkerModelChoice) {
  if (billing === "subscription") return "ChatGPT plan";
  return provider === "anthropic" ? "Anthropic API key, billed by use" : "billed by use";
}

/** Moves a profile to another model, keeping the effort and speed only where it has them. */
function onModel(profile: WorkerProfile, choice: WorkerModelChoice): WorkerProfile {
  const { efforts } = choice;
  const effort = [profile.effort, "medium", ...efforts].find((value) => efforts.includes(value));
  return {
    ...profile,
    provider: choice.provider,
    model: choice.model,
    effort: effort ?? profile.effort,
    fast: profile.fast && choice.fast,
  };
}

export function WorkerProfilesPanel({
  api,
  onBack,
  className,
}: {
  api: WorkerProfilesApi;
  onBack: () => void;
  className: string;
}) {
  const [saved, setSaved] = useState<WorkerProfiles>();
  const [profiles, setProfiles] = useState<WorkerProfile[]>([]);
  const [limit, setLimit] = useState("");
  const [busy, setBusy] = useState(true);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  function show(value: unknown) {
    const next = workerProfilesSchema.parse(value);
    setSaved(next);
    setProfiles(next.profiles);
    setLimit(next.monthlyLimitUsd === null ? "" : String(next.monthlyLimitUsd));
    return next;
  }

  async function load() {
    setBusy(true);
    setError("");
    try {
      show(await api.read());
    } catch {
      setError("Couldn’t load the worker models.");
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => void load(), [api]);

  function edit(id: WorkerProfileId, change: Partial<WorkerProfile>) {
    setStatus("");
    setProfiles((rows) => rows.map((row) => (row.id === id ? { ...row, ...change } : row)));
  }

  async function save({ revision }: WorkerProfiles) {
    setBusy(true);
    setStatus("");
    setError("");
    try {
      const monthlyLimitUsd = limit.trim() ? Number(limit) : null;
      show(await api.save({ revision, profiles, monthlyLimitUsd }));
      setStatus("Saved. New workers use these models.");
    } catch {
      try {
        const latest = workerProfilesSchema.parse(await api.read());
        if (latest.revision === revision) {
          // Keeps the edits, and names a model that the daemon can no longer reach. The mobile apps
          // pass on no reason of the daemon's, so it is read from the choices that are left.
          setSaved(latest);
          // A profile that already had such a model may keep it and was not refused.
          const reachable = new Set(latest.choices.map(modelKey));
          const lost = profiles.filter((profile) => {
            const before = latest.profiles.find(({ id }) => id === profile.id)!;
            return !reachable.has(modelKey(profile)) && modelKey(before) !== modelKey(profile);
          });
          const models = [...new Set(lost.map(({ model }) => model))].join(", ");
          setError(
            models
              ? `Couldn’t save, because Overseer has no access to ${models} now. Nothing changed.`
              : "Couldn’t save. Nothing changed.",
          );
        } else {
          show(latest);
          setError("The settings changed since you opened them. This is the saved version.");
        }
      } catch {
        setError("Couldn’t confirm the change. Open this page again to see what is saved.");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className={className + " standing-panel worker-panel"} aria-labelledby="workers-title">
      <div className="standing-heading">
        <Button variant="ghost" size="icon" aria-label="Back to settings" onClick={onBack}>
          <ChevronLeft />
        </Button>
        <h2 id="workers-title">Worker models</h2>
      </div>
      <p>
        Your assistant handles small things directly. For bulky work, these descriptions help her
        pick a worker. If its model isn’t available, she is told, and no other model is used
        instead.
      </p>
      {error && !saved && <p role="alert">{error}</p>}
      {!saved && !busy && <Button onClick={() => void load()}>Try again</Button>}
      {!saved && busy && <p role="status">Loading…</p>}
      {saved && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy) void save(saved);
          }}
        >
          {profiles.map((profile) => {
            const { id } = profile;
            const choice = saved.choices.find((entry) => modelKey(entry) === modelKey(profile));
            const efforts = choice?.efforts ?? [];
            return (
              <fieldset key={id} disabled={busy} data-profile={id}>
                <legend>{names[id]}</legend>
                {id === "business-calls" && (
                  <small>
                    For calls your assistant places to a business. A change applies to the next
                    call. If this model can’t run, no call is placed.
                  </small>
                )}
                <label>
                  Model
                  <select
                    value={modelKey(profile)}
                    onChange={(event) => {
                      const next = saved.choices.find(
                        (entry) => modelKey(entry) === event.target.value,
                      );
                      if (next) edit(id, onModel(profile, next));
                    }}
                  >
                    {!choice && (
                      <option value={modelKey(profile)}>{profile.model} (not available)</option>
                    )}
                    {saved.choices.map((entry) => (
                      <option key={modelKey(entry)} value={modelKey(entry)}>
                        {entry.label} · {payment(entry)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Effort
                  <select
                    value={profile.effort}
                    disabled={!choice}
                    onChange={(event) => edit(id, { effort: event.target.value })}
                  >
                    {!efforts.includes(profile.effort) && (
                      <option value={profile.effort}>{profile.effort}</option>
                    )}
                    {efforts.map((effort) => (
                      <option key={effort} value={effort}>
                        {effort}
                      </option>
                    ))}
                  </select>
                </label>
                {(choice?.fast || profile.fast) && (
                  <div className="worker-fast">
                    <input
                      id={`fast-${id}`}
                      type="checkbox"
                      checked={profile.fast}
                      disabled={!choice}
                      onChange={(event) => edit(id, { fast: event.target.checked })}
                    />
                    <label htmlFor={`fast-${id}`}>Ask for Fast, which uses the plan sooner</label>
                  </div>
                )}
                <label>
                  What it is for
                  <textarea
                    value={profile.description}
                    rows={4}
                    maxLength={600}
                    required
                    onChange={(event) => edit(id, { description: event.target.value })}
                  />
                </label>
              </fieldset>
            );
          })}
          <label>
            Monthly limit for these workers, in US dollars
            <input
              type="number"
              inputMode="decimal"
              min="0.01"
              max="100000"
              step="0.01"
              placeholder="No limit"
              value={limit}
              disabled={busy}
              onChange={(event) => {
                setStatus("");
                setLimit(event.target.value);
              }}
            />
            <small>
              ${saved.spentUsd.toFixed(2)} used this month on models billed by use. A worker that is
              already running can finish over the limit. Business calls are not limited.
            </small>
          </label>
          <div className="standing-actions">
            <Button type="submit" disabled={busy}>
              Save
            </Button>
            {status && <span role="status">{status}</span>}
          </div>
          {error && <p role="alert">{error}</p>}
        </form>
      )}
    </aside>
  );
}
