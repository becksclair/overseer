import { Check, ChevronDown } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { SelectFieldOption, SelectFieldProps } from "./select-field.tsx";
import { isSheetLayout, SheetHeader, useDismissWhenGone } from "./select-sheet.tsx";
import { useVoicePreview } from "./voice-preview.ts";
import {
  useVoiceSample,
  VoiceSampleGlyph,
  type VoiceSamplePlayer,
  VoiceWaveform,
} from "./voice-sample.tsx";

const PANEL_WIDTH = 332;
const ANCHOR_GAP = 6;
const EDGE_GAP = 12;

/**
 * A voice picker with recordings. Each row holds two separate buttons, one that plays and one that
 * selects, so it is a dialog rather than a listbox whose options may not contain controls.
 */
export function VoiceField({
  label,
  options,
  value,
  disabled = false,
  triggerId,
  describedBy,
  provider = "openai",
  personaId,
  onSelect,
}: SelectFieldProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [opened, setOpened] = useState(false);
  const open = opened && !disabled;
  const current = options.find((option) => option.value === value);
  const name = current?.label ?? "Select an option";
  useDismissWhenGone(trigger, open, () => setOpened(false));

  return (
    <span className="ui-voice-field">
      {current && !disabled && (
        <SelectedVoiceSample
          key={current.value}
          provider={provider}
          personaId={personaId}
          option={current}
          picking={open}
        />
      )}
      <button
        ref={trigger}
        type="button"
        id={triggerId}
        className="ui-select-trigger"
        aria-label={`${label}, ${name}`}
        aria-describedby={describedBy}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-state={open ? "open" : "closed"}
        disabled={disabled}
        onClick={() => setOpened(true)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          setOpened(true);
        }}
      >
        <span className="ui-select-current">{name}</span>
        <ChevronDown aria-hidden="true" />
      </button>
      {open &&
        createPortal(
          <VoiceDialog
            label={label}
            options={options}
            value={value}
            provider={provider}
            personaId={personaId}
            anchor={trigger}
            onSelect={onSelect}
            onClose={() => setOpened(false)}
          />,
          document.body,
        )}
    </span>
  );
}

function SelectedVoiceSample({
  provider,
  personaId,
  option,
  picking,
}: {
  provider: string;
  personaId?: string;
  option: SelectFieldOption;
  picking: boolean;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const { playing, failed, loading, loadFailed, problem, player } = useVoiceSample(button);
  const sample = useVoicePreview(provider, personaId, option.value);
  const active = !!playing || !!loading;
  useDismissWhenGone(button, active, () => player.stop());

  useEffect(() => {
    if (!active) return;
    const stopElsewhere = (event: Event) => {
      if (!button.current?.contains(event.target as Node)) player.stop();
    };
    const stopOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") player.stop();
    };
    document.addEventListener("pointerdown", stopElsewhere, true);
    document.addEventListener("focusin", stopElsewhere, true);
    document.addEventListener("keydown", stopOnEscape, true);
    return () => {
      document.removeEventListener("pointerdown", stopElsewhere, true);
      document.removeEventListener("focusin", stopElsewhere, true);
      document.removeEventListener("keydown", stopOnEscape, true);
    };
  }, [active, player]);
  useEffect(() => {
    if (picking) player.stop();
  }, [picking, player]);

  if (!sample.clip && !sample.load) return null;
  return (
    <span className="ui-voice-selected">
      <PreviewButton
        button={button}
        option={option}
        sample={sample}
        playing={!!playing}
        loading={!!loading}
        player={player}
      />
      {(failed || loadFailed) && (
        <span className="ui-voice-failed" role="status">
          {problem ?? "Couldn’t play. Tap to retry."}
        </span>
      )}
    </span>
  );
}

function VoiceDialog({
  label,
  options,
  value,
  provider,
  personaId,
  anchor,
  onSelect,
  onClose,
}: {
  label: string;
  options: readonly SelectFieldOption[];
  value: string | undefined;
  provider: string;
  personaId?: string;
  anchor: RefObject<HTMLButtonElement | null>;
  onSelect: (value: string) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const panel = useRef<HTMLElement>(null);
  const [sheet, setSheet] = useState(isSheetLayout);
  const { playing, failed, loading, loadFailed, problem, player } = useVoiceSample(panel);
  const failedName = options.find((option) => option.value === (failed?.id ?? loadFailed))?.label;

  const returnFocus = useEffectEvent(() => anchor.current?.focus({ preventScroll: true }));
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    const selected =
      element.querySelector<HTMLElement>('.ui-voice-choice[aria-pressed="true"]') ??
      element.querySelector<HTMLElement>(".ui-voice-choice");
    selected?.focus({ preventScroll: true });
    selected?.scrollIntoView({ block: "nearest" });
    return () => {
      element.close();
      returnFocus();
    };
  }, []);

  useLayoutEffect(() => {
    const align = () => {
      setSheet(isSheetLayout());
      if (anchor.current && panel.current) placePanel(panel.current, anchor.current);
    };
    align();
    window.addEventListener("resize", align);
    window.addEventListener("scroll", align, true);
    return () => {
      window.removeEventListener("resize", align);
      window.removeEventListener("scroll", align, true);
    };
  }, [anchor, sheet]);

  return (
    <dialog
      ref={dialog}
      className="ui-voice-dialog"
      data-layout={sheet ? "sheet" : "popover"}
      aria-label={label}
      onKeyDown={moveFocus}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={panel}
        className="ui-select-content ui-voice-panel"
        data-layout={sheet ? "sheet" : "popover"}
      >
        {sheet && <SheetHeader title={label} panel={panel} onClose={onClose} />}
        <ul className="ui-voice-list">
          {options.map((option) => (
            <VoiceRow
              key={option.value}
              option={option}
              provider={provider}
              personaId={personaId}
              selected={option.value === value}
              playing={playing?.id === option.value}
              loading={loading === option.value}
              player={player}
              onChoose={() => {
                onClose();
                if (option.value !== value) onSelect(option.value);
              }}
            />
          ))}
        </ul>
        <p className="ui-voice-note" role="status">
          {problem ??
            (failedName
              ? `Couldn’t play ${failedName}. Tap to retry.`
              : "AI samples · New previews use API credit")}
        </p>
      </section>
    </dialog>
  );
}

function PreviewButton({
  button,
  option,
  sample: { clip, load },
  playing,
  loading,
  player,
}: {
  button?: RefObject<HTMLButtonElement | null>;
  option: SelectFieldOption;
  sample: ReturnType<typeof useVoicePreview>;
  playing: boolean;
  loading: boolean;
  player: VoiceSamplePlayer;
}) {
  if (!clip && !load) return null;
  return (
    <button
      ref={button}
      type="button"
      className="ui-voice-play"
      data-playing={playing}
      aria-busy={loading}
      aria-label={`${playing || loading ? "Stop" : "Play"} ${option.label} sample`}
      disabled={option.disabled}
      onClick={(event) => {
        // WebKit forwards taps on the SVG through the wrapping label to the picker trigger.
        event.preventDefault();
        if (playing || loading) player.stop();
        else if (clip) player.toggle(clip);
        else if (load) void player.load(option.value, load);
      }}
    >
      <VoiceSampleGlyph playing={playing || loading} />
    </button>
  );
}

function VoiceRow({
  option,
  provider,
  personaId,
  selected,
  playing,
  loading,
  player,
  onChoose,
}: {
  option: SelectFieldOption;
  provider: string;
  personaId?: string;
  selected: boolean;
  playing: boolean;
  loading: boolean;
  player: VoiceSamplePlayer;
  onChoose: () => void;
}) {
  const sample = useVoicePreview(provider, personaId, option.value);
  const { clip } = sample;
  return (
    <li className="ui-voice-row" data-selected={selected} data-playing={playing}>
      <PreviewButton
        option={option}
        sample={sample}
        playing={playing}
        loading={loading}
        player={player}
      />
      <button
        type="button"
        className="ui-voice-choice"
        aria-label={`Select ${option.label}`}
        aria-pressed={selected}
        disabled={option.disabled}
        onClick={onChoose}
      >
        <span className="ui-voice-info">
          <span>{option.label}</span>
          {loading && (
            <span className="ui-voice-hint" role="status">
              Generating sample…
            </span>
          )}
          {!loading && clip && (
            <span className="ui-voice-strip" aria-hidden="true">
              <VoiceWaveform clip={clip} />
              <small>0:{String(Math.round(clip.seconds)).padStart(2, "0")}</small>
            </span>
          )}
        </span>
        <span className="ui-select-item-indicator">{selected && <Check aria-hidden="true" />}</span>
      </button>
    </li>
  );
}

function moveFocus(event: KeyboardEvent<HTMLDialogElement>) {
  const from = (event.target as Element).closest<HTMLElement>(".ui-voice-play, .ui-voice-choice");
  if (!from) return;

  let next: HTMLElement | null | undefined;
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    next = from.parentElement?.querySelector<HTMLElement>(
      event.key === "ArrowLeft" ? ".ui-voice-play" : ".ui-voice-choice",
    );
  } else {
    const column = from.matches(".ui-voice-play") ? ".ui-voice-play" : ".ui-voice-choice";
    const items = [
      ...event.currentTarget.querySelectorAll<HTMLElement>(`${column}:not(:disabled)`),
    ];
    const index = items.indexOf(from);
    if (event.key === "ArrowDown") next = items[(index + 1) % items.length];
    else if (event.key === "ArrowUp") next = items.at(index - 1);
    else if (event.key === "Home") next = items[0];
    else if (event.key === "End") next = items.at(-1);
    else return;
  }
  event.preventDefault();
  next?.focus();
}

function placePanel(panel: HTMLElement, anchor: HTMLElement) {
  for (const property of ["left", "top", "bottom", "width", "max-height"])
    panel.style.removeProperty(property);
  if (isSheetLayout()) return;

  const field = anchor.getBoundingClientRect();
  const width = Math.min(PANEL_WIDTH, innerWidth - 2 * EDGE_GAP);
  const below = innerHeight - field.bottom - ANCHOR_GAP - EDGE_GAP;
  const above = field.top - ANCHOR_GAP - EDGE_GAP;
  panel.style.width = `${width}px`;
  const flip = panel.offsetHeight > below && above > below;
  const left = Math.min(Math.max(EDGE_GAP, field.right - width), innerWidth - width - EDGE_GAP);
  panel.style.left = `${left}px`;
  panel.style[flip ? "bottom" : "top"] =
    `${flip ? innerHeight - field.top + ANCHOR_GAP : field.bottom + ANCHOR_GAP}px`;
  panel.style.maxHeight = `${flip ? above : below}px`;
}
