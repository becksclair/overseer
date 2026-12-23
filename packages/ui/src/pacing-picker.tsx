import { useId, type KeyboardEvent } from "react";
import type { SelectFieldOption, SelectFieldProps } from "./select-field.tsx";

/** The pause each pacing leaves in the illustration, in CSS px. A comparison, not a measurement. */
const PACES: Record<string, { gap: number; description: string }> = {
  low: { gap: 94, description: "Waits longer before replying." },
  medium: { gap: 60, description: "Keeps a natural conversational pace." },
  high: { gap: 24, description: "Replies sooner when you finish speaking." },
};
const DEFAULT_SUFFIX = " (default)";

/** Whether every choice has a place on the timing illustration. Otherwise use the ordinary list. */
export function supportsPacing(options: readonly SelectFieldOption[]): boolean {
  return options.length > 1 && options.every((option) => Object.hasOwn(PACES, option.value));
}

export function PacingField({
  label,
  options,
  value,
  disabled = false,
  triggerId,
  describedBy,
  speaker = "Reply",
  onSelect,
}: SelectFieldProps) {
  const captionId = useId();
  const index = options.findIndex((option) => option.value === value);
  const current = options[index];
  const pace = current && PACES[current.value];

  return (
    <div className="ui-pacing">
      <span className="ui-pacing-note" aria-hidden="true">
        Timing preview
      </span>
      <div
        id={triggerId}
        className="ui-pacing-choices"
        role="radiogroup"
        aria-label={label}
        aria-describedby={[captionId, describedBy].filter(Boolean).join(" ")}
        aria-disabled={disabled || undefined}
        style={{ "--count": options.length, "--index": index } as React.CSSProperties}
        onKeyDown={moveChoice}
      >
        {index >= 0 && <span className="ui-pacing-thumb" aria-hidden="true" />}
        {options.map((option, position) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={position === index}
            aria-label={option.label}
            tabIndex={position === Math.max(0, index) ? 0 : -1}
            disabled={disabled || option.disabled}
            onClick={() => {
              if (position !== index) onSelect(option.value);
            }}
          >
            {option.label.replace(DEFAULT_SUFFIX, "")}
          </button>
        ))}
      </div>
      {pace && (
        <div className="ui-pacing-sample" aria-hidden="true">
          <span>You</span>
          <span>{speaker}</span>
          <PacingWave phase={12} align="xMaxYMid" />
          <i className="ui-pacing-gap" style={{ width: pace.gap }} />
          <PacingWave phase={20} align="xMinYMid" />
        </div>
      )}
      <p id={captionId} className="ui-pacing-caption">
        {current?.description ?? pace?.description ?? "Choose a pace."}
        {current?.label.endsWith(DEFAULT_SUFFIX) && " Default."}
      </p>
    </div>
  );
}

/** Arrow keys, Home and End move the choice, as in any radio group. */
function moveChoice(event: KeyboardEvent<HTMLDivElement>) {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
  if (step === undefined && event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
  const enabled = radios.filter((radio) => !radio.disabled);
  const from = enabled.indexOf(event.target as HTMLButtonElement);
  const next =
    event.key === "Home"
      ? enabled[0]
      : event.key === "End"
        ? enabled.at(-1)
        : enabled.at((from + step!) % enabled.length);
  next?.focus();
  next?.click();
}

const WAVE_WIDTH = 480;
const WAVE_HEIGHT = 50;

/** A made-up stretch of speech. It is cropped at the far side, so it always meets the pause. */
function PacingWave({ phase, align }: { phase: number; align: "xMinYMid" | "xMaxYMid" }) {
  return (
    <svg
      viewBox={`0 0 ${WAVE_WIDTH} ${WAVE_HEIGHT}`}
      preserveAspectRatio={`${align} slice`}
      focusable="false"
    >
      <path d={pacingWavePath(phase)} />
    </svg>
  );
}

function pacingWavePath(phase: number): string {
  let path = "";
  for (let x = 1; x < WAVE_WIDTH; x += 4) {
    const at = x + phase;
    const phrase = 0.08 + 0.57 * Math.sin(at / 27) ** 4 + 0.32 * Math.sin(at / 11) ** 4;
    const reach = (phrase * (0.3 + 0.7 * Math.abs(Math.sin(at * 8.01))) * WAVE_HEIGHT) / 2;
    path += `M${x} ${(WAVE_HEIGHT / 2 - reach).toFixed(1)}v${(2 * reach).toFixed(1)}`;
  }
  return path;
}
