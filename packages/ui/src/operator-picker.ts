import type { OperatorModelChoice, SettingsCapabilities } from "@overseer/protocol";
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

export function mountBrainModel(
  container: HTMLElement,
  read: (id: string) => Promise<OperatorModelChoice>,
) {
  const button = container.ownerDocument.createElement("button");
  button.type = "button";
  button.className = "operator-picker-trigger";
  button.setAttribute("aria-label", "Brain model and reasoning effort");
  const label = container.ownerDocument.createElement("span");
  label.className = "brain-model-label";
  button.append(label);
  const info = container.ownerDocument.createElement("div");
  info.className = "brain-model-info";
  info.popover = "auto";
  button.popoverTargetElement = info;
  container.append(button, info);

  let sessionId: string | undefined;
  let generation: number | undefined;
  let request = 0;
  function show(selection?: OperatorModelChoice) {
    label.textContent = selection?.model.toLowerCase().includes("deepseek") ? "DS" : "AI";
    button.title = selection
      ? [selection.model, selection.effort].filter(Boolean).join(" · ")
      : "Brain";
    info.textContent = button.title.replace(
      /^accounts\/fireworks\/routers\/deepseek-v4p1-flash-(\d+)-ultrafast/,
      "DeepSeek V4.1 Flash $1 Ultrafast",
    );
    button.hidden = !selection;
  }
  show();
  return {
    setSession(id: string | undefined, threadGeneration: number | undefined) {
      if (id === sessionId && generation === threadGeneration) return;
      const current = ++request;
      generation = threadGeneration;
      sessionId = id;
      info.hidePopover();
      show();
      if (id)
        void read(id)
          .then((value) => {
            if (current === request) show(value);
          })
          .catch(() => {});
    },
  };
}
