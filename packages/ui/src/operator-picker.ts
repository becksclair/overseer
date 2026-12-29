import {
  brainSettingsFor,
  chosenBrain,
  chosenBrainSpeed,
  chosenChat,
  chosenChatEffort,
  effortLabel,
  operatorReasoningChoice,
  withBrainChoice,
  withBrainEffort,
  withChatChoice,
  withOperatorOption,
  type ChatUse,
  type ModelInUse,
  type OperatorModelChoice,
  type OperatorSettings,
  type SettingsCapabilities,
  type UnconnectedModel,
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

type SelectEntry = {
  id: string;
  label: string;
  speed?: string | undefined;
  description?: string | undefined;
  disabled?: boolean | undefined;
};

export function fillSelect(
  select: HTMLSelectElement,
  entries: readonly SelectEntry[],
  value: string | undefined,
) {
  select.replaceChildren(
    ...entries.map(({ id, label, speed, description, disabled }) => {
      const option = select.ownerDocument.createElement("option");
      option.value = id;
      option.textContent = label;
      if (speed) option.dataset.speed = speed;
      if (description) option.dataset.description = description;
      if (disabled) option.disabled = true;
      return option;
    }),
  );
  if (value !== undefined) select.value = value;
}

/** Settings reload into the same fields, so a new binding ends the earlier one. */
const modelBindings = new WeakMap<HTMLSelectElement, AbortController>();

type ModelFields = Record<"model" | "effort", HTMLSelectElement> &
  Record<"modelField" | "note", HTMLElement>;

type BrainCatalog = Pick<
  SettingsCapabilities,
  "brain" | "brains" | "brain_use" | "chat" | "operator"
>;

/** What the Settings fields for the Brain show or pick, apart from everything else saved for it. */
export type BrainSelection = { model?: string; speed?: string; effort?: string };
/** The same for typed chat, which has no choice of speed. */
export type ChatSelection = Omit<BrainSelection, "speed">;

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
    const left = chosenBrain(operator.options, brains)!;
    const kept = operatorReasoningChoice(operator, catalog, left)?.value;
    if (kept) next = withBrainEffort(next, left.model, kept);
    next = withBrainChoice(next, choice.model, speed);
  }
  return reasoning && effort !== undefined ? withOperatorOption(next, reasoning.id, effort) : next;
}

/** Empty while the chat follows the Brain, or where the daemon offers no choice for it. */
export function chatSelection(
  operator: OperatorSettings,
  { chat }: Pick<BrainCatalog, "chat">,
): ChatSelection {
  const choice = chat && chosenChat(operator.options, chat);
  if (!choice) return {};
  return { model: choice.model, effort: chosenChatEffort(operator.options, choice) };
}

/** Applies a pick for the chat to `operator`. Nothing that the Brain has changes with it. */
export function withChatSelection(
  operator: OperatorSettings,
  { model, effort }: ChatSelection,
  { chat }: Pick<BrainCatalog, "chat">,
): OperatorSettings {
  const choice = chat?.choices.find((entry) => entry.model === model);
  if (!choice) return operator;
  const isNew = effort !== chosenChatEffort(operator.options, choice);
  return withChatChoice(operator, choice.model, isNew ? effort : undefined);
}

/** Which model answers now, and why it is not the picked one if it is another. */
export function inUseText(now: ModelInUse | undefined): string {
  if (!now) return "";
  const { model_label, instead_of } = now;
  const usual = instead_of?.model_label;
  switch (instead_of?.because) {
    case "busy":
      return `Now: ${model_label}, until its present work is done. Then ${usual}.`;
    case "unavailable":
      return `Now: ${model_label}, because ${usual} was unavailable.`;
    case "not_connected":
      return `Now: ${model_label}, because the account for ${usual} is not connected.`;
    default:
      return `Now: ${model_label}.`;
  }
}

/** The same for the chat, where nothing answers if its model has no account and no other steps in. */
export function chatInUseText({ now, first_unconnected, choices }: ChatUse): string {
  return !now && first_unconnected
    ? `The account for ${choices[0]!.model_label} is not connected.`
    : inUseText(now);
}

const NOT_CONNECTED = "Account not connected";
/** Shown for what it is, and nobody can pick it. */
const unconnectedEntries = (models: readonly UnconnectedModel[] = []): SelectEntry[] =>
  models.map(({ model, model_label }) => ({
    id: model,
    label: model_label,
    description: NOT_CONNECTED,
    disabled: true,
  }));

/**
 * Fills a field for a model and the one for its effort, which is filled again when the model
 * changes. Returns a reader for the effort that they pick.
 */
function bindModelFields(
  fields: ModelFields,
  entries: readonly SelectEntry[],
  current: string | undefined,
  /** For the entry that is picked now. */
  describe: () => { efforts?: { values: string[]; value: string | undefined }; note: string },
  changed: () => void,
): () => string | undefined {
  let hasEffort = false;
  const sync = () => {
    const { efforts, note } = describe();
    hasEffort = efforts !== undefined;
    const levels = (efforts?.values ?? []).map((id) => ({ id, label: effortLabel(id) }));
    fillSelect(fields.effort, levels, efforts?.value);
    fields.effort.disabled = !hasEffort;
    fields.note.textContent = note;
    changed();
  };
  fields.modelField.hidden = !entries.length;
  fillSelect(fields.model, entries, current);

  modelBindings.get(fields.model)?.abort();
  const binding = new AbortController();
  modelBindings.set(fields.model, binding);
  fields.model.addEventListener("change", sync, { signal: binding.signal });
  sync();
  return () => (hasEffort ? fields.effort.value : undefined);
}

/**
 * Fills the Settings fields for the Brain's model and effort. Each speed a model runs at is its own
 * entry. Returns a reader for what they pick.
 */
export function bindBrainDefaults(
  fields: ModelFields,
  /** The latest settings with every pick so far applied, read again on each change. */
  latest: () => OperatorSettings,
  capabilities: BrainCatalog,
  changed: () => void = () => {},
): () => BrainSelection {
  const { brain, brains = [], brain_use, chat, operator: catalog } = capabilities;
  const entries = brains.flatMap((choice) =>
    (choice.speeds.length ? choice.speeds : [undefined]).map((speed) => ({
      id: [choice.model, speed?.id].filter(Boolean).join(" "),
      label: choice.model_label,
      choice,
      speed,
    })),
  );
  const picked = () => entries.find(({ id }) => id === fields.model.value);
  const current = brainSelection(latest(), capabilities);
  const effort = bindModelFields(
    fields,
    [
      ...entries.map(({ id, label, speed }) => ({ id, label, speed: speed?.id })),
      ...unconnectedEntries(entries.length ? brain_use?.unconnected : []),
    ],
    entries.find(
      ({ choice, speed }) => choice.model === current.model && speed?.id === current.speed,
    )?.id,
    () => {
      const { choice, speed } = picked() ?? {};
      const settings = choice ? brainSettingsFor(latest(), choice.model, brains) : latest();
      const efforts = operatorReasoningChoice(settings, catalog, choice ?? brain);
      const label = (choice ?? brain)?.model_label;
      const note = [
        !choice && label && `Uses ${label}.`,
        choice?.note,
        speed?.note,
        (choice || efforts) && "The Brain model and effort are for calls and other work.",
        // A daemon from before the chat had a choice here does not say whether it has its own.
        (choice || efforts) && !chat && "Typed chat can have its own.",
        brains.length > 1 && "Another model applies the next time you talk.",
        efforts && "A new effort applies from the next request.",
        speed && "A new speed also applies to work that is going on with this model.",
      ];
      return { efforts, note: note.filter(Boolean).join(" ") };
    },
    changed,
  );
  return () => {
    const entry = picked();
    return { model: entry?.choice.model, speed: entry?.speed?.id, effort: effort() };
  };
}

/** The same for typed chat, whose fields are only there where it has a model of its own. */
export function bindChatDefaults(
  fields: ModelFields,
  latest: () => OperatorSettings,
  capabilities: BrainCatalog,
  changed: () => void = () => {},
): () => ChatSelection {
  const { choices = [], unconnected, first_unconnected } = capabilities.chat ?? {};
  const picked = () => choices.find(({ model }) => model === fields.model.value);
  const { model: current } = chatSelection(latest(), capabilities);
  const effort = bindModelFields(
    fields,
    [
      ...(capabilities.chat && !current ? [{ id: "", label: "Same as the Brain" }] : []),
      ...choices.map(({ model, model_label }, index) => ({
        id: model,
        label: model_label,
        // The chat keeps the one that it begins with. Once another is picked, nobody can go back.
        description: first_unconnected && index === 0 ? NOT_CONNECTED : undefined,
        disabled: first_unconnected && index === 0 && model !== current,
      })),
      ...unconnectedEntries(unconnected),
    ],
    current ?? "",
    () => {
      const choice = picked();
      const values = choice?.effort?.values.map(String);
      return {
        efforts: choice && values && { values, value: chosenChatEffort(latest().options, choice) },
        note: "The chat model and effort are for what you type, for checks on your goals and for deciding whether an incoming message is worth telling you about. A new choice applies from your next message.",
      };
    },
    changed,
  );
  return () => ({ model: picked()?.model, effort: effort() });
}
