import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { SelectField, type SelectFieldOption, type SelectKind } from "./select-field.tsx";
import { animatePane, revealPane, useValueChange } from "./workspace-motion.ts";

const REFRESH_EVENT = "overseer-select-refresh";
let generatedSelectId = 0;

type SelectState = { value?: string; disabled: boolean; options: SelectFieldOption[] };

const KINDS: readonly SelectKind[] = ["list", "persona", "voice", "model", "pacing", "effort"];
const KINDS_BY_ID: Record<string, SelectKind> = {
  "settings-persona": "persona",
  "settings-phone-inbound-persona": "persona",
  "settings-phone-outbound-persona": "persona",
  "settings-voice": "voice",
  "settings-phone-inbound-voice": "voice",
  "settings-phone-outbound-voice": "voice",
  "settings-model": "model",
  "settings-effort": "effort",
  "settings-chat-effort": "effort",
  "settings-speech-eagerness": "pacing",
};

/** The presentation a select asked for with `data-select-kind`, or the one its ID implies. */
export function selectKind(select: HTMLSelectElement): SelectKind {
  const declared = KINDS.find((kind) => kind === select.dataset.selectKind);
  return declared ?? KINDS_BY_ID[select.id] ?? "list";
}

export function readNativeSelectState(select: HTMLSelectElement): SelectState {
  const options = Array.from(select.options, (option) => ({
    value: option.value,
    label: option.label,
    disabled: option.disabled,
    ...(option.dataset?.speed && { speed: option.dataset.speed }),
    ...(option.dataset?.description && { description: option.dataset.description }),
  }));
  const hasSelected = options.some((option) => option.value === select.value);
  return {
    value: hasSelected ? select.value : undefined,
    disabled: select.disabled,
    options,
  };
}

function selectLabel(select: HTMLSelectElement): string {
  const label = select.closest("label")?.cloneNode(true) as HTMLLabelElement | undefined;
  for (const extra of label?.querySelectorAll("select, .ui-select-mount, .api-term") ?? [])
    extra.remove();
  return label?.textContent?.trim() || select.getAttribute("aria-label") || select.id || "Select";
}

export function observeNativeSelect(
  source: HTMLSelectElement,
  onState: (state: SelectState) => void,
): () => void {
  const refresh = () => onState(readNativeSelectState(source));
  const observer = new MutationObserver(refresh);
  observer.observe(source, {
    attributes: true,
    childList: true,
    subtree: true,
    characterData: true,
    attributeFilter: [
      "disabled",
      "label",
      "value",
      "data-speed",
      "data-description",
      "data-provider",
      "data-persona-id",
      "data-speaker",
    ],
  });
  source.addEventListener("change", refresh);
  source.addEventListener(REFRESH_EVENT, refresh);
  return () => {
    observer.disconnect();
    source.removeEventListener("change", refresh);
    source.removeEventListener(REFRESH_EVENT, refresh);
  };
}

function EnhancedSelect({
  source,
  mount,
  triggerId,
}: {
  source: HTMLSelectElement;
  mount: HTMLElement;
  triggerId: string;
}) {
  const [state, setState] = useState(() => readNativeSelectState(source));
  const selectedValue = state.options.some((option) => option.value === source.value)
    ? source.value
    : state.value;

  useEffect(() => observeNativeSelect(source, setState), [source]);
  useValueChange(selectedValue, () => {
    revealPane(
      mount.querySelector(".ui-select-current, .ui-select-static, .ui-pacing-caption"),
      0,
      4,
    );
    animatePane(
      mount.querySelector(".ui-pacing-sample > svg:last-child"),
      [{ opacity: 0.4 }, { opacity: 1 }],
      { duration: 265 },
    );
  });

  return (
    <SelectField
      kind={selectKind(source)}
      label={selectLabel(source)}
      options={state.options}
      value={selectedValue}
      disabled={state.disabled}
      triggerId={triggerId}
      describedBy={source.getAttribute("aria-describedby") ?? undefined}
      provider={source.dataset.provider}
      personaId={source.dataset.personaId}
      speaker={source.dataset.speaker}
      onSelect={(nextValue) => {
        source.value = nextValue;
        source.dispatchEvent(new Event("change", { bubbles: true }));
      }}
    />
  );
}

export function enhanceNativeSelect(select: HTMLSelectElement): void {
  if (select.dataset.enhancedSelect === "true") return;
  select.dataset.enhancedSelect = "true";
  select.classList.add("ui-native-select-source");
  select.tabIndex = -1;
  select.setAttribute("aria-hidden", "true");
  const triggerId = select.id ? `${select.id}-trigger` : `ui-select-trigger-${++generatedSelectId}`;
  // The list is live, and retargeting a label drops it.
  const labels = Array.from(select.labels ?? []);
  for (const label of labels) label.htmlFor = triggerId;
  const wrappingLabel = select.closest("label");
  if (wrappingLabel) {
    wrappingLabel.htmlFor = triggerId;
    wrappingLabel.classList.add("ui-select-field");
  }
  const mount = document.createElement("span");
  mount.className = "ui-select-mount";
  select.after(mount);
  createRoot(mount).render(<EnhancedSelect source={select} mount={mount} triggerId={triggerId} />);
}

export function enhanceNativeSelects(root: ParentNode = document): void {
  for (const select of root.querySelectorAll<HTMLSelectElement>("select")) {
    enhanceNativeSelect(select);
  }
}

export function refreshEnhancedSelect(select: HTMLSelectElement): void {
  select.dispatchEvent(new Event(REFRESH_EVENT));
}
