import {
  isOperatorReasoningOption,
  type OperatorModelChoice,
  type SettingsCapabilities,
} from "@overseer/protocol";
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Funnel,
  Search,
  Star,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

type Provider = SettingsCapabilities["operator"]["providers"][number];
type Model = Provider["models"][number];
type PageProps = {
  dialog: HTMLDialogElement;
  providers: Provider[];
  current?: OperatorModelChoice;
  allowInitialChoice?: boolean;
  message: string;
  searchCatalog(query: string): Promise<Provider[]>;
  save(choice: OperatorModelChoice): Promise<void>;
};

function modelKey(instanceId: string, model: string) {
  return JSON.stringify([instanceId, model]);
}

function readCatalogPreference(name: string): Set<string> {
  try {
    const stored: unknown = JSON.parse(
      localStorage.getItem("overseer.operatorCatalog." + name) ?? "[]",
    );
    return new Set(Array.isArray(stored) ? stored.filter((v) => typeof v === "string") : []);
  } catch {
    return new Set();
  }
}

function writeCatalogPreference(name: string, next: Set<string>) {
  try {
    localStorage.setItem("overseer.operatorCatalog." + name, JSON.stringify([...next]));
  } catch {
    // The active picker still works if this host cannot persist preferences.
  }
}

function useCatalogPreference(name: string) {
  const [keys, setKeys] = useState<Set<string>>(() => readCatalogPreference(name));
  function toggle(id: string) {
    const next = new Set(keys);
    if (!next.delete(id)) next.add(id);
    setKeys(next);
    writeCatalogPreference(name, next);
  }
  return [keys, toggle] as const;
}

export type FavoritePreferences = {
  favorites: Set<string>;
  unfavorited: Set<string>;
};

export function isModelFavorite(
  key: string,
  fromCatalog: boolean | undefined,
  preferences: FavoritePreferences,
) {
  return fromCatalog ? !preferences.unfavorited.has(key) : preferences.favorites.has(key);
}

export function toggleFavoritePreference(
  preferences: FavoritePreferences,
  key: string,
  fromCatalog: boolean | undefined,
): FavoritePreferences {
  const favorites = new Set(preferences.favorites);
  const unfavorited = new Set(preferences.unfavorited);
  if (isModelFavorite(key, fromCatalog, preferences)) {
    favorites.delete(key);
    if (fromCatalog) unfavorited.add(key);
  } else {
    unfavorited.delete(key);
    if (!fromCatalog) favorites.add(key);
  }
  return { favorites, unfavorited };
}

function useFavoritePreferences() {
  const [preferences, setPreferences] = useState<FavoritePreferences>(() => ({
    favorites: readCatalogPreference("favorites"),
    unfavorited: readCatalogPreference("unfavorited"),
  }));
  function toggle(key: string, fromCatalog?: boolean) {
    const next = toggleFavoritePreference(preferences, key, fromCatalog);
    setPreferences(next);
    writeCatalogPreference("favorites", next.favorites);
    writeCatalogPreference("unfavorited", next.unfavorited);
  }
  return [preferences, toggle] as const;
}

// Search results extend the opening catalog so a selected model remains editable after clearing search.
function extendCatalog(catalog: Provider[], results: Provider[]): Provider[] {
  return catalog.map((provider) => {
    const extra = results.find((p) => p.instance_id === provider.instance_id);
    if (!extra?.models.length) return provider;
    const models = new Map(provider.models.map((model) => [model.id, model]));
    for (const model of extra.models) models.set(model.id, model);
    return { ...provider, models: [...models.values()] };
  });
}

function favoriteModel(key: string, catalog: Provider[]) {
  try {
    const [providerId, model] = JSON.parse(key);
    const provider = catalog.find((p) => p.instance_id === providerId);
    if (
      typeof model === "string" &&
      provider?.omitted_models &&
      !provider.models.some((m) => m.id === model)
    )
      return model;
  } catch {
    // Ignore obsolete or malformed client preferences.
  }
}

function effortLabel(value?: string) {
  if (!value) return "Provider default";
  if (value === "xhigh") return "Extra High";
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function OperatorModelPage({
  dialog,
  providers,
  current,
  allowInitialChoice,
  message,
  searchCatalog,
  save,
}: PageProps) {
  const [draft, setDraft] = useState(current);
  const [query, setQuery] = useState("");
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [manageHidden, setManageHidden] = useState(false);
  const [favoritePreferences, toggleFavorite] = useFavoritePreferences();
  const [hidden, toggleHidden] = useCatalogPreference("hidden");
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [reasoning, setReasoning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const reasonButton = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const [catalog, setCatalog] = useState(providers);
  const [searchNotice, setSearchNotice] = useState("");
  const search = query.trim().toLowerCase();
  useEffect(() => {
    const terms = new Set<string>();
    if (search && providers.some((provider) => provider.omitted_models)) terms.add(search);
    if (!search && favoritesOnly) {
      for (const key of favoritePreferences.favorites) {
        const model = favoriteModel(key, providers);
        if (model) terms.add(model.slice(0, 200));
      }
    }
    let active = true;
    setSearchNotice("");
    if (!terms.size) return;
    const timer = setTimeout(async () => {
      setSearchNotice("Searching catalog…");
      try {
        for (const term of terms) {
          const results = await searchCatalog(term);
          if (!active) return;
          setCatalog((known) => extendCatalog(known, results));
        }
        setSearchNotice("");
      } catch {
        if (active) setSearchNotice("Couldn’t search the full catalog.");
      }
    }, 200);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [search, favoritesOnly, favoritePreferences.favorites, providers, searchCatalog]);
  const selected = catalog
    .find((p) => p.instance_id === draft?.instanceId)
    ?.models.find((m) => m.id === draft?.model);
  const effort = selected?.options.find((o) => isOperatorReasoningOption(o.id));
  const values = effort?.values.map(String) ?? [];
  const ready = Boolean(current || (allowInitialChoice && providers.length));
  const searchWords = search.split(/\s+/).filter(Boolean);
  const groups = catalog
    .map((provider) => ({
      provider,
      models: provider.models.filter((model) => {
        const key = modelKey(provider.instance_id, model.id);
        return (
          (manageHidden ||
            !hidden.has(key) ||
            (draft?.instanceId === provider.instance_id && draft.model === model.id)) &&
          (!favoritesOnly || isModelFavorite(key, model.favorite, favoritePreferences)) &&
          searchWords.every((term) =>
            [
              provider.display_name,
              provider.instance_id,
              provider.driver_kind,
              model.label,
              model.id,
            ].some((text) => text?.toLowerCase().includes(term)),
          )
        );
      }),
    }))
    .filter((group) => group.models.length > 0);

  function returnToModels() {
    setReasoning(false);
    requestAnimationFrame(() => reasonButton.current?.focus({ preventScroll: true }));
  }
  useEffect(() => {
    function cancel(event: Event) {
      if (saving || reasoning) event.preventDefault();
      if (!saving && reasoning) returnToModels();
    }
    dialog.addEventListener("cancel", cancel);
    return () => dialog.removeEventListener("cancel", cancel);
  }, [dialog, reasoning, saving]);
  function pick(instanceId: string, model: Model) {
    setDraft(
      current?.instanceId === instanceId && current.model === model.id
        ? current
        : { instanceId, model: model.id },
    );
    setNotice("");
  }
  async function done() {
    if (!ready || saving) return;
    if (!draft || !selected) {
      setNotice("Choose an available model to apply.");
      requestAnimationFrame(() => status.current?.scrollIntoView({ block: "nearest" }));
      return;
    }
    if (
      draft.instanceId === current?.instanceId &&
      draft.model === current.model &&
      draft.effort === current.effort
    ) {
      dialog.close();
      return;
    }
    setSaving(true);
    setNotice("Applying…");
    try {
      await save(draft);
    } catch (error) {
      setSaving(false);
      setNotice(error instanceof Error ? error.message : "Unable to apply model.");
      requestAnimationFrame(() => status.current?.scrollIntoView({ block: "nearest" }));
    }
  }
  return (
    <>
      <header className="picker-toolbar">
        <button
          ref={backButton}
          className="picker-icon"
          type="button"
          aria-label={reasoning ? "Back to models" : "Close model picker"}
          disabled={saving}
          onClick={() => (reasoning ? returnToModels() : dialog.close())}
        >
          {reasoning ? <ArrowLeft /> : <X />}
        </button>
        {reasoning ? (
          <h2 className="picker-title">Reasoning</h2>
        ) : (
          <>
            <label className="picker-search">
              <Search aria-hidden="true" />
              <input
                aria-label="Find a model"
                placeholder="Find a model"
                type="search"
                maxLength={200}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setCollapsed([]);
                }}
              />
            </label>
            <button
              type="button"
              className="picker-icon"
              aria-label="Show favorites"
              title="Show favorites"
              aria-pressed={favoritesOnly}
              onClick={() => setFavoritesOnly(!favoritesOnly)}
            >
              <Funnel />
            </button>
            <button
              type="button"
              className="picker-done"
              disabled={!ready || saving}
              onClick={done}
            >
              Done
            </button>
          </>
        )}
      </header>
      <div className="picker-scroll" hidden={reasoning}>
        <div className="picker-content">
          <p className="picker-status" role="status" ref={status}>
            {notice ||
              searchNotice ||
              message ||
              (current && !selected ? "Current model: " + current.model : "")}
          </p>
          {groups.map(({ provider, models }) => {
            const id = provider.instance_id;
            const expanded = !collapsed.includes(id);
            return (
              <section className="picker-section" key={id}>
                <button
                  className="picker-group-heading"
                  type="button"
                  aria-expanded={expanded}
                  onClick={() =>
                    setCollapsed(expanded ? [...collapsed, id] : collapsed.filter((p) => p !== id))
                  }
                >
                  <span
                    className="chat-provider-icon"
                    data-provider={(provider.driver_kind ?? id).toLowerCase()}
                    aria-hidden="true"
                  />
                  {provider.display_name}
                  <ChevronDown aria-hidden="true" />
                </button>
                {expanded && (
                  <div className="picker-list">
                    {models.map((model) => {
                      const key = modelKey(id, model.id);
                      const checked = draft?.instanceId === id && draft.model === model.id;
                      const favorite = isModelFavorite(key, model.favorite, favoritePreferences);
                      return (
                        <div className="picker-model-row" data-selected={checked} key={model.id}>
                          <label className="picker-model">
                            <input
                              type="radio"
                              name="operator-model"
                              checked={checked}
                              disabled={saving}
                              onChange={() => pick(id, model)}
                            />
                            <span>{model.label}</span>
                          </label>
                          <button
                            type="button"
                            className="picker-star"
                            aria-pressed={favorite}
                            aria-label={(favorite ? "Unfavorite " : "Favorite ") + model.label}
                            onClick={() => toggleFavorite(key, model.favorite)}
                          >
                            <Star fill={favorite ? "currentColor" : "none"} />
                          </button>
                          {manageHidden && (
                            <button
                              type="button"
                              className="picker-star"
                              aria-label={(hidden.has(key) ? "Show " : "Hide ") + model.label}
                              aria-pressed={hidden.has(key)}
                              onClick={() => toggleHidden(key)}
                            >
                              {hidden.has(key) ? <EyeOff /> : <Eye />}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
          {ready && !groups.length && (
            <p className="picker-status">
              {favoritesOnly ? "No matching favorites." : "No matching models."}
            </p>
          )}
          {values.length > 0 && (
            <section className="picker-section">
              <h3 className="picker-heading">Options</h3>
              <div className="picker-list">
                <button
                  ref={reasonButton}
                  type="button"
                  className="picker-option"
                  disabled={saving}
                  onClick={() => {
                    setReasoning(true);
                    backButton.current?.focus();
                  }}
                >
                  Reasoning{" "}
                  <span className="picker-value">
                    {effortLabel(draft?.effort)}
                    <ChevronRight />
                  </span>
                </button>
              </div>
            </section>
          )}
          {ready && (
            <section className="picker-section">
              <h3 className="picker-heading">Catalog</h3>
              <div className="picker-list">
                <button
                  type="button"
                  role="switch"
                  aria-checked={manageHidden}
                  className="picker-option"
                  onClick={() => setManageHidden(!manageHidden)}
                >
                  Manage hidden models <span className="picker-toggle" aria-hidden="true" />
                </button>
              </div>
            </section>
          )}
        </div>
      </div>
      {reasoning && draft && (
        <div className="picker-scroll">
          <div className="picker-content">
            <h3 className="picker-heading">{selected?.label}</h3>
            <div className="picker-list">
              {[undefined, ...values].map((value) => (
                <label className="picker-effort" key={value ?? ""}>
                  <input
                    type="radio"
                    name="operator-effort"
                    checked={draft.effort === value}
                    onChange={() => {
                      setDraft({ ...draft, effort: value });
                      setNotice("");
                      returnToModels();
                    }}
                  />
                  <span>{effortLabel(value)}</span>
                </label>
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
