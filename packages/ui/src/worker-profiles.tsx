import {
  workerProfilesSchema,
  workerProfileSettingsSchema,
  type WorkerModelChoice,
  type WorkerProfile,
  type WorkerProfileId,
  type WorkerProfiles,
  type WorkerProfileSettings,
} from "@overseer/protocol";
import { ChevronLeft } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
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

/** How long typing may pause before it is saved. */
const PAUSE_MS = 700;

type Place = WorkerProfileId | "limit";

const modelKey = ({ provider, model }: Pick<WorkerProfile, "provider" | "model">) =>
  `${provider} ${model}`;

/** Reads an amount typed with a comma or a point. Three digits after either are thousands. */
function dollars(text: string) {
  const [, whole, cents = "0"] =
    /^\$?\s*([1-9]\d{0,2}(?:[.,]\d{3})+|\d+)(?:[.,](\d{1,2}))?$/u.exec(text) ?? [];
  return whole ? Number(`${whole.replace(/[.,]/gu, "")}.${cents}`) : NaN;
}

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
  const [loading, setLoading] = useState(true);
  /** Where the last change was made, because what came of it is said there. */
  const [place, setPlace] = useState<Place>("everyday");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  // A save outlives the render that started it and must see what was typed since.
  const draft = useRef({
    revision: 0,
    profiles,
    limit,
    changed: false,
    saving: false,
    again: false,
    pause: undefined as ReturnType<typeof setTimeout> | undefined,
  }).current;

  function show(next: WorkerProfiles) {
    draft.revision = next.revision;
    draft.profiles = next.profiles;
    draft.limit = next.monthlyLimitUsd?.toFixed(2).replace(/\.00$/u, "") ?? "";
    draft.changed = false;
    setSaved(next);
    setProfiles(draft.profiles);
    setLimit(draft.limit);
  }

  async function load() {
    setLoading(true);
    setError("");
    try {
      show(workerProfilesSchema.parse(await api.read()));
    } catch {
      setError("Couldn’t load the worker models.");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => void load(), [api]);

  const leave = useEffectEvent(() => void save());
  useEffect(() => () => leave(), []);

  /** Saves a choice at once and typing after a pause. Leaving the field or the page saves too. */
  function change(at: Place, typing: boolean) {
    draft.changed = true;
    setPlace(at);
    setStatus("");
    setError("");
    setProfiles(draft.profiles);
    setLimit(draft.limit);
    clearTimeout(draft.pause);
    if (typing) draft.pause = setTimeout(() => void save(), PAUSE_MS);
    else void save();
  }
  function edit(id: WorkerProfileId, part: Partial<WorkerProfile>, typing = false) {
    draft.profiles = draft.profiles.map((row) => (row.id === id ? { ...row, ...part } : row));
    change(id, typing);
  }

  async function save() {
    clearTimeout(draft.pause);
    if (!draft.changed) return;
    if (draft.saving) {
      draft.again = true;
      return;
    }
    const { revision, profiles: sent } = draft;
    const amount = draft.limit.trim();
    const settings = workerProfileSettingsSchema.safeParse({
      revision,
      profiles: sent,
      monthlyLimitUsd: amount ? dollars(amount) : null,
    });
    if (!settings.success) {
      // Everything is saved together, so the fault can be elsewhere on the page and is named.
      const unnamed = sent.find(({ description }) => !description.trim());
      setError(
        unnamed
          ? `Not saved. Say what “${names[unnamed.id]}” is for.`
          : "Not saved. Enter a monthly limit up to 100,000, or leave it empty for no limit.",
      );
      return;
    }
    draft.changed = false;
    draft.saving = true;
    setError("");
    setStatus("Saving…");
    try {
      const next = workerProfilesSchema.parse(await api.save(settings.data));
      // What is on the page stays, because it can be newer than this reply.
      draft.revision = next.revision;
      setSaved(next);
      setStatus(draft.changed ? "" : "Saved");
    } catch {
      setStatus("");
      draft.again = false;
      try {
        const latest = workerProfilesSchema.parse(await api.read());
        if (latest.revision === revision) {
          // Keeps the edits, and names a model that the daemon can no longer reach. The mobile apps
          // pass on no reason of the daemon's, so it is read from the choices that are left.
          draft.changed = true;
          setSaved(latest);
          // A profile that already had such a model may keep it and was not refused.
          const reachable = new Set(latest.choices.map(modelKey));
          const lost = sent.filter((profile) => {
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
        draft.changed = true;
        setError("Couldn’t confirm that this was saved.");
      }
    } finally {
      draft.saving = false;
    }
    if (draft.again) {
      draft.again = false;
      await save();
    }
  }

  const outcome = (at: Place) =>
    at === place && (
      <>
        {status && <small role="status">{status}</small>}
        {error && (
          <div className="settings-problem">
            <span role="alert">{error}</span>
            {draft.changed && (
              <Button type="button" size="sm" variant="outline" onClick={() => void save()}>
                Try again
              </Button>
            )}
          </div>
        )}
      </>
    );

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
      {!saved && !loading && <Button onClick={() => void load()}>Try again</Button>}
      {!saved && loading && <p role="status">Loading…</p>}
      {saved && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          {profiles.map((profile) => {
            const { id } = profile;
            const choice = saved.choices.find((entry) => modelKey(entry) === modelKey(profile));
            const efforts = choice?.efforts ?? [];
            return (
              <fieldset key={id} data-profile={id}>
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
                    onChange={(event) => edit(id, { description: event.target.value }, true)}
                    onBlur={() => void save()}
                  />
                </label>
                {outcome(id)}
              </fieldset>
            );
          })}
          <label>
            Monthly limit for these workers, in US dollars
            <input
              inputMode="decimal"
              placeholder="No limit"
              value={limit}
              onChange={(event) => {
                draft.limit = event.target.value;
                change("limit", true);
              }}
              onBlur={() => void save()}
            />
            <small>
              ${saved.spentUsd.toFixed(2)} used this month on models billed by use. A worker that is
              already running can finish over the limit. Business calls are not limited.
            </small>
          </label>
          {outcome("limit")}
        </form>
      )}
    </aside>
  );
}
