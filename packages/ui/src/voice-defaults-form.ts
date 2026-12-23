import type { SettingsCapabilities } from "@overseer/protocol";
import {
  bindBrainDefaults,
  brainSelection,
  fillSelect,
  type BrainSelection,
} from "./operator-picker.ts";
import {
  DEFAULTS_FIELDS,
  type DefaultsField,
  type DefaultsFieldState,
  type DefaultsValues,
  type DefaultsView,
  type VoiceDefaults,
} from "./voice-defaults.ts";

type Persona = SettingsCapabilities["personas"][number];

export type VoiceDefaultsElements = {
  persona: HTMLSelectElement;
  /** Hidden while the persona has no voices to choose between. */
  voiceField: HTMLElement;
  voice: HTMLSelectElement;
  model: HTMLSelectElement;
  pacing: HTMLSelectElement;
  brainModelField: HTMLElement;
  brainModel: HTMLSelectElement;
  effort: HTMLSelectElement;
  note: HTMLElement;
};

const FIELD_NAMES: Record<DefaultsField, string> = {
  persona: "persona and voice",
  model: "voice model",
  pacing: "reply pacing",
  brain: "Brain settings",
};

const REDRAW_MS = 50;

const sentence = (text: string) => (/[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

export function defaultsProblem(field: DefaultsFieldState | undefined): string {
  switch (field?.state) {
    case "failed":
      return `Not saved. ${sentence(field.reason)}`;
    case "unconfirmed":
      return `Overseer did not confirm this change. ${sentence(field.reason)}`;
    case "conflict":
      return "Changed on another device. Your choice is not saved.";
    default:
      return "";
  }
}

/** The one-line status for the whole group. Problems are explained beside their own field. */
export function defaultsStatus({ fields, justSaved }: DefaultsView): string {
  const states = Object.values(fields).map(({ state }) => state);
  if (states.includes("saving")) return "Saving…";
  if (states.length) return "Some changes are not saved";
  return justSaved ? "Saved for new sessions" : "";
}

/** Shows the defaults in their controls and saves each change as it is made. */
export function bindVoiceDefaults(options: {
  defaults: VoiceDefaults;
  elements: VoiceDefaultsElements;
  /** The personas to offer. The selected one is always among them. */
  personas(
    all: SettingsCapabilities["personas"],
    selectedId: string,
  ): Pick<Persona, "id" | "displayName" | "revision">[];
  modelLabel?(model: SettingsCapabilities["realtime"]["models"][number]): string;
  status(text: string): void;
  /** Tells an enhanced select that its source changed. */
  refreshSelect(select: HTMLSelectElement): void;
}) {
  const { defaults, elements } = options;
  const { persona, voiceField, voice, model, pacing, brainModel, effort } = elements;
  let capabilities: SettingsCapabilities | undefined;
  let pickedBrain: (() => BrainSelection) | undefined;

  const fill = (
    select: HTMLSelectElement,
    choices: ReadonlyArray<{ id: string; label: string }>,
    value: string | undefined,
  ) => {
    // An unchanged list keeps its options, so an open menu or a focused control is left alone.
    const listed = Array.from(select.options, (option) => [option.value, option.textContent]);
    const wanted = choices.map(({ id, label }) => [id, label]);
    const sameList = JSON.stringify(listed) === JSON.stringify(wanted);
    if (sameList && select.value === value) return;
    if (!sameList) fillSelect(select, choices, undefined);
    select.value = value ?? "";
    options.refreshSelect(select);
  };

  const voicesFor = (personaId: string) => {
    const voices = capabilities?.personas.find((item) => item.id === personaId)?.voices ?? [];
    return voices.length > 1 ? voices : [];
  };
  const showVoices = ({ persona: personaId, voice: chosen }: DefaultsValues["persona"]) => {
    const voices = voicesFor(personaId);
    const known = voices.some(({ id }) => id === chosen);
    fill(voice, voices, known ? chosen : voices[0]?.id);
    voiceField.hidden = !voices.length;
    // A host's own `display` rule would otherwise win over the hidden attribute.
    voiceField.style.display = voices.length ? "" : "none";
  };

  const onBrainPick = () => {
    if (pickedBrain) defaults.pick("brain", pickedBrain());
  };
  const showBrain = (view: DefaultsView) => {
    if (!capabilities) return;
    pickedBrain = bindBrainDefaults(
      { model: brainModel, modelField: elements.brainModelField, effort, note: elements.note },
      () => (defaults.view() ?? view).picked.operator,
      capabilities,
      () => [brainModel, effort].forEach(options.refreshSelect),
    );
    // The binding refills the efforts first, so a new model is saved with its own effort.
    brainModel.removeEventListener("change", onBrainPick);
    brainModel.addEventListener("change", onBrainPick);
  };

  const problems = new Map<DefaultsField, ReturnType<typeof problemRow>>();
  function problemRow(field: DefaultsField, control: HTMLSelectElement, anchor: HTMLElement) {
    const doc = control.ownerDocument;
    const row = doc.createElement("div");
    row.className = "settings-problem";
    row.hidden = true;
    const text = doc.createElement("span");
    text.setAttribute("role", "alert");
    const button = (run: () => void) => {
      const element = doc.createElement("button");
      element.type = "button";
      element.className = "button";
      element.addEventListener("click", () => {
        run();
        // The row goes away with the focus on it. An enhanced select also replaces its trigger a
        // few milliseconds after its value changes, so the focus moves there once that is done.
        setTimeout(() => {
          if (doc.activeElement === doc.body) doc.getElementById(`${control.id}-trigger`)?.focus();
        }, REDRAW_MS);
      });
      return element;
    };
    const retry = button(() => defaults.retry(field));
    const discard = button(() => defaults.discard(field));
    const actions = doc.createElement("div");
    actions.append(retry, discard);
    row.append(text, actions);
    anchor.after(row);
    return { row, text, retry, discard };
  }
  const showProblems = (fields: DefaultsView["fields"]) => {
    for (const [field, { row, text, retry, discard }] of problems) {
      const message = defaultsProblem(fields[field]);
      row.hidden = !message;
      if (text.textContent !== message) text.textContent = message;
      const conflict = fields[field]?.state === "conflict";
      retry.textContent = conflict ? "Use mine" : "Retry";
      discard.textContent = conflict ? "Keep theirs" : "Undo";
      for (const button of [retry, discard])
        button.setAttribute("aria-label", `${button.textContent}: ${FIELD_NAMES[field]}`);
    }
  };

  const show = () => {
    const view = defaults.view();
    if (!view || !capabilities) return;
    const { picked } = view;
    const speech = capabilities.realtime.speech_eagerness;
    fill(
      persona,
      options.personas(capabilities.personas, picked.persona_id).map((item) => ({
        id: item.id,
        label: `${item.displayName} · r${item.revision}`,
      })),
      picked.persona_id,
    );
    showVoices({ persona: picked.persona_id, voice: picked.realtime.voice });
    fill(
      model,
      capabilities.realtime.models
        .filter((item) => item.selectable)
        .map((item) => ({ id: item.id, label: options.modelLabel?.(item) ?? item.label })),
      picked.realtime.model,
    );
    fill(
      pacing,
      speech.options.map(({ id, label }) => ({
        id,
        label: id === speech.default ? `${label} (default)` : label,
      })),
      picked.realtime.speech_eagerness ?? speech.default,
    );
    const speaker = capabilities.personas.find((item) => item.id === picked.persona_id);
    pacing.dataset.speaker =
      speaker?.id === "base" ? "Overseer" : (speaker?.displayName ?? "Reply");
    for (const [index, option] of Array.from(pacing.options).entries()) {
      const description = speech.options[index]?.description;
      if (description && option.dataset.description !== description)
        option.dataset.description = description;
    }
    const brain = JSON.stringify(brainSelection(picked.operator, capabilities));
    if (!pickedBrain || JSON.stringify(pickedBrain()) !== brain) showBrain(view);
    showProblems(view.fields);
    options.status(defaultsStatus(view));
  };

  persona.addEventListener("change", () => {
    const saved = defaults.view()?.saved.settings;
    if (!saved) return;
    // Going back to the saved persona brings back its saved voice.
    const next =
      saved.persona_id === persona.value ? saved.realtime.voice : voicesFor(persona.value)[0]?.id;
    defaults.pick("persona", { persona: persona.value, voice: next });
  });
  voice.addEventListener("change", () =>
    defaults.pick("persona", { persona: persona.value, voice: voice.value }),
  );
  model.addEventListener("change", () =>
    defaults.pick("model", model.value as DefaultsValues["model"]),
  );
  pacing.addEventListener("change", () =>
    defaults.pick("pacing", pacing.value as DefaultsValues["pacing"]),
  );
  effort.addEventListener("change", onBrainPick);

  const controls: Record<DefaultsField, HTMLSelectElement> = {
    persona,
    model,
    pacing,
    brain: effort,
  };
  for (const field of DEFAULTS_FIELDS) {
    const control = controls[field];
    const anchor = field === "persona" ? voiceField : (control.closest("label") ?? control);
    problems.set(field, problemRow(field, control, anchor));
  }
  defaults.subscribe(show);

  return {
    /** Offers the choices the service reports now. */
    show(next: SettingsCapabilities) {
      capabilities = next;
      pickedBrain = undefined;
      show();
    },
  };
}
