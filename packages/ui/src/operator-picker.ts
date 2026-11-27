import type { OperatorModelChoice, SettingsCapabilities } from "@overseer/protocol";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { OperatorModelPage } from "./operator-model-page";

type PickerHost = {
  ensureSession(): Promise<string>;
  capabilities(search?: string): Promise<SettingsCapabilities>;
  read(sessionId: string): Promise<OperatorModelChoice>;
  save(sessionId: string, choice: OperatorModelChoice): Promise<OperatorModelChoice>;
};

export function mountOperatorPicker(container: HTMLElement, host: PickerHost) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "operator-picker-trigger";
  button.setAttribute("aria-label", "Choose operator model and reasoning");
  button.setAttribute("aria-haspopup", "dialog");
  button.title = "Choose operator model and reasoning";
  const icon = document.createElement("span");
  icon.className = "chat-provider-icon";
  icon.setAttribute("aria-hidden", "true");
  const chevron = document.createElement("span");
  chevron.textContent = "⌄";
  chevron.setAttribute("aria-hidden", "true");
  button.append(icon, chevron);
  container.append(button);

  const dialog = document.createElement("dialog");
  dialog.className = "operator-picker-dialog";
  dialog.setAttribute("aria-label", "Operator model");
  dialog.tabIndex = -1;
  document.body.append(dialog);
  const root = createRoot(dialog);

  let sessionId: string | undefined;
  let openedFor: string | undefined;
  let ticket = 0;
  function display(selection?: OperatorModelChoice) {
    icon.dataset.provider = selection?.instanceId.toLowerCase() ?? "";
    button.title = selection
      ? [selection.model, selection.effort].filter(Boolean).join(" · ")
      : "Choose operator model and reasoning";
  }
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    ticket++;
    openedFor = undefined;
    root.render(null);
  });
  async function catalog(search?: string) {
    const { operator } = await host.capabilities(search);
    if (!operator.available) throw new Error("Operator model catalog is unavailable.");
    return operator.providers;
  }
  button.addEventListener("click", async () => {
    const opening = ++ticket;
    const active = () => ticket === opening && dialog.open;
    function render(
      message: string,
      providers: SettingsCapabilities["operator"]["providers"] = [],
      current?: OperatorModelChoice,
    ) {
      root.render(
        createElement(OperatorModelPage, {
          key: opening + (current ? "-ready" : "-loading"),
          dialog,
          providers,
          current,
          message,
          searchCatalog: catalog,
          save: async (choice) => {
            if (!active() || !openedFor || button.disabled)
              throw new Error("The current thread changed.");
            const result = await host.save(openedFor, choice);
            if (active()) {
              display(result);
              dialog.close();
            }
          },
        }),
      );
    }
    dialog.showModal();
    render("Loading models…");
    try {
      const id = sessionId ?? (await host.ensureSession());
      if (!active()) return;
      if (button.disabled || (sessionId && id !== sessionId)) {
        dialog.close();
        return;
      }
      openedFor = id;
      const [providers, current] = await Promise.all([catalog(), host.read(id)]);
      if (!active()) return;
      display(current);
      if (!providers.some((provider) => provider.models.length || provider.omitted_models))
        throw new Error("No operator models available.");
      const provider = providers.find((p) => p.instance_id === current.instanceId);
      if (provider?.omitted_models && !provider.models.some((m) => m.id === current.model)) {
        const match = (await catalog(current.model.slice(0, 200)))
          .find((p) => p.instance_id === current.instanceId)
          ?.models.find((m) => m.id === current.model);
        if (!active()) return;
        if (match) {
          render(
            "",
            providers.map((p) => (p === provider ? { ...p, models: [...p.models, match] } : p)),
            current,
          );
          return;
        }
      }
      render("", providers, current);
    } catch (error) {
      if (active()) render(error instanceof Error ? error.message : "Unable to load models.");
    }
  });
  return {
    setSession(id: string | undefined, busy: boolean) {
      if (id !== sessionId) {
        if (sessionId !== undefined && dialog.open) dialog.close();
        sessionId = id;
        display();
        // A session read started before the page opened must not overwrite a later selection.
        const reading = ticket;
        if (id)
          void host
            .read(id)
            .then((value) => {
              if (id === sessionId && !dialog.open && ticket === reading) display(value);
            })
            .catch(() => {});
      }
      if (busy && openedFor && dialog.open) dialog.close();
      button.disabled = busy;
    },
  };
}
