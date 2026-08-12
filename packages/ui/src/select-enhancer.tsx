import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Select, SelectContent, SelectItem, SelectTrigger } from "./select.tsx";

const REFRESH_EVENT = "overseer-select-refresh";
let generatedSelectId = 0;

type SelectOption = { value: string; label: string; disabled: boolean };
type SelectState = { value?: string; disabled: boolean; options: SelectOption[] };

export function readNativeSelectState(select: HTMLSelectElement): SelectState {
  return {
    value: select.value || undefined,
    disabled: select.disabled,
    options: Array.from(select.options, (option) => ({
      value: option.value,
      label: option.label,
      disabled: option.disabled,
    })),
  };
}

function selectLabel(select: HTMLSelectElement): string {
  const label = select.closest("label")?.cloneNode(true) as HTMLLabelElement | undefined;
  label?.querySelector("select")?.remove();
  label?.querySelector(".ui-select-mount")?.remove();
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
    attributeFilter: ["disabled", "label", "value"],
  });
  source.addEventListener("change", refresh);
  source.addEventListener(REFRESH_EVENT, refresh);
  return () => {
    observer.disconnect();
    source.removeEventListener("change", refresh);
    source.removeEventListener(REFRESH_EVENT, refresh);
  };
}

function EnhancedSelect({ source, triggerId }: { source: HTMLSelectElement; triggerId: string }) {
  const [state, setState] = useState(() => readNativeSelectState(source));
  const selectedValue = source.value || state.value;

  useEffect(() => observeNativeSelect(source, setState), [source]);

  return (
    <Select
      key={`${selectedValue ?? ""}:${state.options.map((option) => option.value).join("\u0000")}`}
      value={selectedValue ?? ""}
      disabled={state.disabled || state.options.length === 0}
      onValueChange={(nextValue) => {
        source.value = nextValue;
        source.dispatchEvent(new Event("change", { bubbles: true }));
      }}
    >
      <SelectTrigger id={triggerId} aria-label={selectLabel(source)}>
        <span className="ui-select-current">
          {state.options.find((option) => option.value === selectedValue)?.label ??
            "Select an option"}
        </span>
      </SelectTrigger>
      <SelectContent>
        {state.options.map((option) => (
          <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function enhanceNativeSelect(select: HTMLSelectElement): void {
  if (select.dataset.enhancedSelect === "true") return;
  select.dataset.enhancedSelect = "true";
  select.classList.add("ui-native-select-source");
  select.tabIndex = -1;
  select.setAttribute("aria-hidden", "true");
  const triggerId = select.id ? `${select.id}-trigger` : `ui-select-trigger-${++generatedSelectId}`;
  const wrappingLabel = select.closest("label");
  if (wrappingLabel) wrappingLabel.htmlFor = triggerId;
  const mount = document.createElement("span");
  mount.className = "ui-select-mount";
  select.after(mount);
  createRoot(mount).render(<EnhancedSelect source={select} triggerId={triggerId} />);
}

export function enhanceNativeSelects(root: ParentNode = document): void {
  for (const select of root.querySelectorAll<HTMLSelectElement>("select")) {
    enhanceNativeSelect(select);
  }
}

export function refreshEnhancedSelect(select: HTMLSelectElement): void {
  select.dispatchEvent(new Event(REFRESH_EVENT));
}
