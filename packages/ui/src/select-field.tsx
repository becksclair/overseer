import { useRef, useState, type ReactNode } from "react";
import { PacingField, supportsPacing } from "./pacing-picker.tsx";
import { isSheetLayout, useDismissWhenGone } from "./select-sheet.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger } from "./select.tsx";
import { SpeedBolt } from "./speed-bolt.tsx";
import { VoiceField } from "./voice-picker.tsx";

export const EMPTY_SELECT_OPTION_VALUE = "\u0000__overseer_empty_option__";

/** How a field presents its choices. Every kind offers all of them. */
export type SelectKind = "list" | "persona" | "voice" | "model" | "pacing" | "effort";
export type SelectFieldOption = {
  value: string;
  label: string;
  disabled: boolean;
  /** Drawn as a lightning bolt after the label. */
  speed?: string;
  /** A second, quieter line in the open list. */
  description?: string;
};
export type SelectFieldProps = {
  label: string;
  options: readonly SelectFieldOption[];
  value: string | undefined;
  disabled?: boolean;
  triggerId?: string;
  describedBy?: string;
  /** Whose voice IDs a voice field holds. */
  provider?: string;
  personaId?: string;
  /** Who replies in the pacing illustration. */
  speaker?: string;
  onSelect: (value: string) => void;
};

/** Radix reserves the empty string for "nothing selected", so an empty option needs a stand-in. */
export function encodeRadixSelectValue(value: string): string {
  return value === "" ? EMPTY_SELECT_OPTION_VALUE : value;
}

export function decodeRadixSelectValue(value: string): string {
  return value === EMPTY_SELECT_OPTION_VALUE ? "" : value;
}

export function SelectField({ kind, ...props }: SelectFieldProps & { kind: SelectKind }) {
  const choices = props.options
    .map((option) => encodeRadixSelectValue(option.value))
    .join("\u0000");
  if (kind === "voice")
    return (
      <VoiceField key={JSON.stringify([props.provider, props.personaId, choices])} {...props} />
    );
  if (kind === "pacing" && supportsPacing(props.options)) return <PacingField {...props} />;
  if (kind === "model" && props.options.length === 1 && props.options[0]!.value === props.value) {
    return (
      <span id={props.triggerId} className="ui-select-static">
        {props.options[0]!.label}
        <SpeedBolt speed={props.options[0]!.speed} />
      </span>
    );
  }
  return <ListField key={choices} kind={kind} {...props} />;
}

function ListField({
  kind,
  label,
  options,
  value,
  disabled: fieldDisabled = false,
  triggerId,
  describedBy,
  onSelect,
}: SelectFieldProps & { kind: SelectKind }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [opened, setOpened] = useState(false);
  // Chosen on opening and kept through closing. Radix waits for a new animation to end otherwise.
  const [sheet, setSheet] = useState(false);
  const disabled = fieldDisabled || options.length === 0;
  const open = opened && !disabled;
  const close = () => setOpened(false);
  const current = options.find((option) => option.value === value);
  useDismissWhenGone(trigger, open, close);

  return (
    <Select
      open={open}
      value={current ? encodeRadixSelectValue(current.value) : ""}
      disabled={disabled}
      onOpenChange={(next) => {
        if (next) setSheet(isSheetLayout());
        setOpened(next);
      }}
      onValueChange={(next) => {
        const chosen = options.find((option) => option.value === decodeRadixSelectValue(next));
        if (chosen && chosen !== current) onSelect(chosen.value);
      }}
    >
      <SelectTrigger ref={trigger} id={triggerId} aria-label={label} aria-describedby={describedBy}>
        {current && optionIcon(kind, current)}
        <span className="ui-select-current">
          {current ? optionText(kind, current).text : "Select an option"}
          <SpeedBolt speed={current?.speed} />
        </span>
      </SelectTrigger>
      <SelectContent
        label={label}
        sheet={sheet}
        onClose={close}
        container={trigger.current?.closest<HTMLElement>("dialog:modal")}
      >
        {options.map((option) => {
          const { text, detail } = optionText(kind, option);
          const itemValue = encodeRadixSelectValue(option.value);
          return (
            <SelectItem
              key={itemValue}
              value={itemValue}
              disabled={option.disabled}
              icon={optionIcon(kind, option)}
              description={detail}
            >
              {text}
              <SpeedBolt speed={option.speed} />
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
}

function optionText(kind: SelectKind, option: SelectFieldOption) {
  const persona = kind === "persona" ? /^(.+) · r(\d+)$/.exec(option.label) : null;
  if (!persona) return { text: option.label, detail: option.description };
  const revision = `Revision ${persona[2]}`;
  return {
    text: persona[1]!,
    detail: option.description ? `${option.description} · ${revision}` : revision,
  };
}

const effortBars = new Map<string, number>([
  ["none", 0],
  ["minimal", 1],
  ["low", 1],
  ["medium", 2],
  ["high", 3],
  ["xhigh", 3],
  ["max", 3],
]);

function optionIcon(kind: SelectKind, option: SelectFieldOption): ReactNode {
  if (kind === "effort") {
    const level = effortBars.get(option.value);
    if (level === undefined) return undefined;
    return (
      <span className="ui-effort" aria-hidden="true">
        {[1, 2, 3].map((bar) => (
          <span key={bar} data-filled={bar <= level} />
        ))}
      </span>
    );
  }
  if (kind !== "persona") return undefined;
  return (
    <span className="ui-persona-face" data-persona={option.value} aria-hidden="true">
      {option.label.slice(0, 1)}
    </span>
  );
}
