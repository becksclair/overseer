import {
  brainSettingsFor,
  chosenBrain,
  chosenBrainSpeed,
  operatorReasoningChoice,
  withBrainChoice,
  withBrainEffort,
  withOperatorOption,
  type OperatorModelChoice,
  type OperatorSettings,
  type SessionModel,
  type SessionModelUpdate,
  type SettingsCapabilities,
} from "@overseer/protocol";
type Providers = SettingsCapabilities["operator"]["providers"];

export async function includeCurrentModel(
  providers: Providers,
  current: OperatorModelChoice | undefined,
  catalog: (search: string) => Promise<Providers>,
): Promise<Providers> {
  const provider = providers.find((item) => item.instance_id === current?.instanceId);
  if (
    current &&
    provider?.omitted_models &&
    !provider.models.some((model) => model.id === current.model)
  ) {
    const match = (await catalog(current.model.slice(0, 200)))
      .find((item) => item.instance_id === current.instanceId)
      ?.models.find((model) => model.id === current.model);
    if (match)
      return providers.map((item) =>
        item === provider ? { ...item, models: [...item.models, match] } : item,
      );
  }
  return providers;
}

const effortLabel = (value: string) =>
  value === "xhigh" ? "Extra High" : value.charAt(0).toUpperCase() + value.slice(1);

export function fillSelect(
  select: HTMLSelectElement,
  entries: ReadonlyArray<{ id: string; label: string }>,
  value: string | undefined,
) {
  select.replaceChildren(
    ...entries.map(({ id, label }) => {
      const option = select.ownerDocument.createElement("option");
      option.value = id;
      option.textContent = label;
      return option;
    }),
  );
  if (value !== undefined) select.value = value;
}

/** Settings reload into the same fields, so a new binding ends the earlier one. */
const brainBindings = new WeakMap<HTMLSelectElement, AbortController>();

type BrainDefaultsFields = Record<"model" | "effort", HTMLSelectElement> &
  Record<"modelField" | "note", HTMLElement>;

type BrainCatalog = Pick<SettingsCapabilities, "brain" | "brains" | "operator">;

/** What the Settings fields for the Brain show or pick, apart from everything else saved for it. */
export type BrainSelection = { model?: string; speed?: string; effort?: string };

export function brainSelection(
  operator: OperatorSettings,
  { brain, brains = [], operator: catalog }: BrainCatalog,
): BrainSelection {
  const choice = chosenBrain(operator.options, brains);
  return {
    model: choice?.model,
    speed: choice && chosenBrainSpeed(operator.options, choice),
    effort: operatorReasoningChoice(operator, catalog, choice ?? brain)?.value,
  };
}

/** Applies a pick to `operator`, keeping its other options and what each other model remembers. */
export function withBrainSelection(
  operator: OperatorSettings,
  { model, speed, effort }: BrainSelection,
  { brain, brains = [], operator: catalog }: BrainCatalog,
): OperatorSettings {
  const choice = brains.find((entry) => entry.model === model);
  if (model !== undefined && !choice) return operator;

  const settings = choice ? brainSettingsFor(operator, choice.model, brains) : operator;
  const reasoning = operatorReasoningChoice(settings, catalog, choice ?? brain);
  let next = operator;
  if (choice) {
    // The model being left keeps its effort for the next time it is picked.
    const left = chosenBrain(operator.options, brains)!;
    const kept = operatorReasoningChoice(operator, catalog, left)?.value;
    if (kept) next = withBrainEffort(next, left.model, kept);
    next = withBrainChoice(next, choice.model, speed);
  }
  return reasoning && effort !== undefined ? withOperatorOption(next, reasoning.id, effort) : next;
}

/**
 * Fills the Settings fields for the Brain's model and effort, refilling the effort when the model
 * changes. Each speed a model runs at is its own entry. Returns a reader for what they pick.
 */
export function bindBrainDefaults(
  fields: BrainDefaultsFields,
  /** The latest settings with every pick so far applied, read again on each change. */
  latest: () => OperatorSettings,
  { brain, brains = [], operator: catalog }: BrainCatalog,
  changed: () => void = () => {},
): () => BrainSelection {
  const entries = brains.flatMap((choice) =>
    (choice.speeds.length ? choice.speeds : [undefined]).map((speed) => ({
      id: [choice.model, speed?.id].filter(Boolean).join(" "),
      label: choice.model_label,
      choice,
      speed,
    })),
  );
  const picked = () => entries.find(({ id }) => id === fields.model.value);
  let reasoning: ReturnType<typeof operatorReasoningChoice>;
  const sync = () => {
    const { choice, speed } = picked() ?? {};
    const settings = choice ? brainSettingsFor(latest(), choice.model, brains) : latest();
    reasoning = operatorReasoningChoice(settings, catalog, choice ?? brain);
    const efforts = (reasoning?.values ?? []).map((id) => ({ id, label: effortLabel(id) }));
    fillSelect(fields.effort, efforts, reasoning?.value);
    fields.effort.disabled = !reasoning;

    // A pick is not in use until it is saved, so only a Brain with no choices is named here.
    const label = (choice ?? brain)?.model_label;
    fields.note.textContent = [
      choice
        ? "Applies to new chats."
        : label
          ? `New chats use ${label}.`
          : "Applies to new sessions.",
      choice?.note,
      speed?.note,
      speed && "A new speed also applies to open chats on this model.",
      label && "To change an existing chat’s effort, use the badge beside the message box.",
    ]
      .filter(Boolean)
      .join(" ");
    changed();
  };

  const current = brainSelection(latest(), { brain, brains, operator: catalog });
  fields.modelField.hidden = !entries.length;
  fillSelect(
    fields.model,
    entries,
    entries.find(
      ({ choice, speed }) => choice.model === current.model && speed?.id === current.speed,
    )?.id,
  );
  entries.forEach((entry, index) => {
    if (entry.speed) fields.model.options[index]!.dataset.speed = entry.speed.id;
  });

  brainBindings.get(fields.model)?.abort();
  const binding = new AbortController();
  brainBindings.set(fields.model, binding);
  fields.model.addEventListener("change", sync, { signal: binding.signal });
  sync();
  return () => {
    const entry = picked();
    return {
      model: entry?.choice.model,
      speed: entry?.speed?.id,
      effort: reasoning && fields.effort.value,
    };
  };
}

export function mountBrainModel(
  container: HTMLElement,
  model: (id: string, change?: SessionModelUpdate) => Promise<SessionModel>,
) {
  const doc = container.ownerDocument;
  const button = doc.createElement("button");
  button.type = "button";
  button.className = "operator-picker-trigger";
  button.setAttribute("aria-label", "Brain model and reasoning effort");
  const label = doc.createElement("span");
  label.className = "brain-model-label";
  button.append(label);

  const info = doc.createElement("div");
  info.className = "brain-model-info";
  info.popover = "auto";
  const title = doc.createElement("strong");
  const note = doc.createElement("p");
  const choices = doc.createElement("div");
  choices.setAttribute("role", "group");
  choices.setAttribute("aria-label", "Reasoning effort for this chat");
  const status = doc.createElement("div");
  status.setAttribute("role", "status");
  info.append(title, note, choices, status);
  button.popoverTargetElement = info;
  button.hidden = true;
  container.append(button, info);

  let sessionId: string | undefined;
  let generation: number | undefined;
  let request = 0;
  let saving = false;

  function show(selection: SessionModel) {
    const { instanceId, model: name, effort, efforts, threadGeneration, adaptive } = selection;
    const value = effort ?? "Provider default";
    label.textContent = adaptive ? "Auto" : effort ? effortLabel(effort) : "Brain";
    button.title = [name, value].join(" · ");
    title.textContent = [selection.modelLabel ?? name, value].join(" · ");
    button.setAttribute("aria-description", title.textContent);
    button.hidden = false;
    note.textContent = adaptive
      ? "Typed tasks can choose effort automatically. Pick a level to keep it fixed until Reset."
      : "Reasoning effort for this chat until Reset.";
    choices.replaceChildren();
    note.hidden = !efforts?.length || threadGeneration === undefined;
    if (threadGeneration === undefined) return;
    for (const level of efforts ?? []) {
      const option = doc.createElement("button");
      option.type = "button";
      option.textContent = effortLabel(level);
      option.setAttribute("aria-pressed", String(!adaptive && level === effort));
      option.addEventListener("click", () => {
        if (saving || (!adaptive && level === effort)) return;
        void load({
          instanceId,
          model: name,
          effort: level,
          expectedThreadGeneration: threadGeneration,
        });
      });
      choices.append(option);
    }
  }

  async function load(change?: SessionModelUpdate) {
    if (!sessionId) return;
    const current = ++request;
    saving = !!change;
    choices.inert = true;
    status.textContent = change ? "Saving…" : "Loading…";
    try {
      const result = await model(sessionId, change);
      if (current !== request) return;
      show(result);
      status.textContent = change ? "Saved for this chat." : "";
    } catch (error) {
      if (current !== request) return;
      if (!change) {
        button.hidden = false;
        label.textContent = "Brain";
        button.title = title.textContent = "Brain model unavailable";
        button.setAttribute("aria-description", button.title);
        note.hidden = true;
        choices.replaceChildren();
      }
      status.textContent =
        error instanceof Error ? error.message : "Could not load Brain settings.";
    } finally {
      if (current === request) {
        saving = false;
        choices.inert = false;
      }
    }
  }

  info.addEventListener("toggle", (event) => {
    if (event.newState === "open" && !saving) void load();
  });
  return {
    setSession(id: string | undefined, threadGeneration: number | undefined) {
      if (id === sessionId && generation === threadGeneration) return;
      ++request;
      generation = threadGeneration;
      sessionId = id;
      info.hidePopover();
      button.hidden = true;
      if (id) void load();
    },
  };
}
