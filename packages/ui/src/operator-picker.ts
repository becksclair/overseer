import type {
  OperatorModelChoice,
  SessionModel,
  SessionModelUpdate,
  SettingsCapabilities,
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

export function brainDefaultsNote(brain: SettingsCapabilities["brain"]) {
  return brain
    ? `New chats use ${brain.model_label}. To change an existing chat’s effort, use the badge beside the message box.`
    : "Applies to new sessions.";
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

  // Refresh when opened, including after a missed reply or a change from another client.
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
