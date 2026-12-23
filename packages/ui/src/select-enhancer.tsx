import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { SpeedBolt } from "./speed-bolt.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger } from "./select.tsx";

const REFRESH_EVENT = "overseer-select-refresh";
export const EMPTY_SELECT_OPTION_VALUE = "\u0000__overseer_empty_option__";
let generatedSelectId = 0;

type SelectOption = {
  value: string;
  label: string;
  disabled: boolean;
  /** From `data-speed`, drawn as a lightning bolt after the label. */
  speed?: string;
};
type SelectState = { value?: string; disabled: boolean; options: SelectOption[] };

export function encodeRadixSelectValue(value: string): string {
  return value === "" ? EMPTY_SELECT_OPTION_VALUE : value;
}

export function decodeRadixSelectValue(value: string): string {
  return value === EMPTY_SELECT_OPTION_VALUE ? "" : value;
}

export function readNativeSelectState(select: HTMLSelectElement): SelectState {
  const options = Array.from(select.options, (option) => ({
    value: option.value,
    label: option.label,
    disabled: option.disabled,
    ...(option.dataset?.speed && { speed: option.dataset.speed }),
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
  const selectedValue = state.options.some((option) => option.value === source.value)
    ? source.value
    : state.value;
  const current = state.options.find((option) => option.value === selectedValue);
  const radixValue = selectedValue !== undefined ? encodeRadixSelectValue(selectedValue) : "";

  useEffect(() => observeNativeSelect(source, setState), [source]);

  return (
    <Select
      key={`${radixValue}:${state.options.map((option) => encodeRadixSelectValue(option.value)).join("\u0000")}`}
      value={radixValue}
      disabled={state.disabled || state.options.length === 0}
      onValueChange={(nextValue) => {
        source.value = decodeRadixSelectValue(nextValue);
        source.dispatchEvent(new Event("change", { bubbles: true }));
      }}
    >
      <SelectTrigger id={triggerId} aria-label={selectLabel(source)}>
        <span className="ui-select-current">
          {current?.label ?? "Select an option"}
          <SpeedBolt speed={current?.speed} />
        </span>
      </SelectTrigger>
      <SelectContent>
        {state.options.map((option) => {
          const itemValue = encodeRadixSelectValue(option.value);
          return (
            <SelectItem key={itemValue} value={itemValue} disabled={option.disabled}>
              {option.label}
              <SpeedBolt speed={option.speed} />
            </SelectItem>
          );
        })}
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
