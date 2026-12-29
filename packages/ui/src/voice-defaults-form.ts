import type { SettingsCapabilities } from "@overseer/protocol";
import {
  bindBrainDefaults,
  bindChatDefaults,
  brainSelection,
  chatSelection,
  fillSelect,
  chatInUseText,
  inUseText,
  type BrainSelection,
  type ChatSelection,
} from "./operator-picker.ts";
import {
  DEFAULTS_FIELDS,
  type DefaultsField,
  type DefaultsFieldState,
  type DefaultsValues,
  type DefaultsView,
  type VoiceDefaults,
} from "./voice-defaults.ts";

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
  /** Says which model calls and other work have now. */
  brainNow: HTMLElement;
  /** The fields for typed chat are hidden while it has no model of its own. */
  chatModelField: HTMLElement;
  chatModel: HTMLSelectElement;
  chatEffortField: HTMLElement;
  chatEffort: HTMLSelectElement;
  chatNote: HTMLElement;
  chatNow: HTMLElement;
};

const FIELD_NAMES: Record<DefaultsField, string> = {
  persona: "persona and voice",
  model: "voice model",
  pacing: "reply pacing",
  brain: "Brain settings",
  chat: "chat settings",
};

const REDRAW_MS = 50;

function withoutNow(capabilities: SettingsCapabilities | undefined) {
  if (!capabilities) return undefined;
  const { brain_use, chat, ...others } = capabilities;
  return {
    ...others,
    brain_use: { ...brain_use, now: undefined },
    chat: chat && { ...chat, now: undefined },
  };
}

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
export function defaultsStatus({ fields, justSaved, lastSaved }: DefaultsView): string {
  const states = Object.values(fields).map(({ state }) => state);
  if (states.includes("saving")) return "Saving…";
  if (states.length) return "Some changes are not saved";
  if (lastSaved === "chat") return "Saved for your next message";
  return justSaved ? "Saved for the next time you talk" : "";
}

/** Shows the defaults in their controls and saves each change as it is made. */
export function bindVoiceDefaults(options: {
  defaults: VoiceDefaults;
  elements: VoiceDefaultsElements;
  modelLabel?(model: SettingsCapabilities["realtime"]["models"][number]): string;
  status(text: string): void;
  /** Tells an enhanced select that its source changed. */
  refreshSelect(select: HTMLSelectElement): void;
}) {
  const { defaults, elements } = options;
  const { persona, voiceField, voice, model, pacing, brainModel, effort } = elements;
  const { chatModel, chatEffort } = elements;
  let capabilities: SettingsCapabilities | undefined;
  let pickedBrain: (() => BrainSelection) | undefined;
  let pickedChat: (() => ChatSelection) | undefined;
  let reads = 0;

  const fill = (
    select: HTMLSelectElement,
    choices: ReadonlyArray<{ id: string; label: string }>,
    value: string | undefined,
  ) => {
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
    if (voice.dataset.personaId !== personaId) voice.dataset.personaId = personaId;
    const voices = voicesFor(personaId);
    const known = voices.some(({ id }) => id === chosen);
    fill(voice, voices, known ? chosen : voices[0]?.id);
    voiceField.hidden = !voices.length;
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
    brainModel.removeEventListener("change", onBrainPick);
    brainModel.addEventListener("change", onBrainPick);
  };

  const onChatPick = () => {
    if (pickedChat) defaults.pick("chat", pickedChat());
  };
  const showChat = (view: DefaultsView) => {
    if (!capabilities) return;
    pickedChat = bindChatDefaults(
      {
        model: chatModel,
        modelField: elements.chatModelField,
        effort: chatEffort,
        note: elements.chatNote,
      },
      () => (defaults.view() ?? view).picked.operator,
      capabilities,
      () => [chatModel, chatEffort].forEach(options.refreshSelect),
    );
    chatModel.removeEventListener("change", onChatPick);
    chatModel.addEventListener("change", onChatPick);
  };
  const showNow = ({ brain_use, chat }: SettingsCapabilities) => {
    for (const [element, text] of [
      [elements.brainNow, inUseText(brain_use?.now)],
      [elements.chatNow, chat ? chatInUseText(chat) : ""],
    ] as const) {
      if (element.textContent !== text) element.textContent = text;
      element.hidden = !text;
    }
    for (const element of [elements.chatEffortField, elements.chatNote]) element.hidden = !chat;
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
      capabilities.personas
        .filter(({ audience }) => audience !== "public")
        .map((item) => ({ id: item.id, label: `${item.displayName} · r${item.revision}` })),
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
    const chat = JSON.stringify(chatSelection(picked.operator, capabilities));
    if (!pickedChat || JSON.stringify(pickedChat()) !== chat) showChat(view);
    showNow(capabilities);
    showProblems(view.fields);
    options.status(defaultsStatus(view));
  };

  persona.addEventListener("change", () => {
    const saved = defaults.view()?.saved.settings;
    if (!saved) return;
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
  chatEffort.addEventListener("change", onChatPick);

  const controls: Record<DefaultsField, HTMLSelectElement> = {
    persona,
    model,
    pacing,
    brain: effort,
    chat: chatEffort,
  };
  for (const field of DEFAULTS_FIELDS) {
    const control = controls[field];
    const anchor = field === "persona" ? voiceField : (control.closest("label") ?? control);
    problems.set(field, problemRow(field, control, anchor));
  }
  defaults.subscribe(show);

  /** Offers the choices the service reports now. */
  const offer = (next: SettingsCapabilities) => {
    // Another model that answers now is no reason to fill a list again that may be open.
    if (JSON.stringify(withoutNow(next)) !== JSON.stringify(withoutNow(capabilities))) {
      pickedBrain = undefined;
      pickedChat = undefined;
    }
    capabilities = next;
    show();
  };
  return {
    show: offer,
    /** Asks again for the choices and for the models that answer now. Only the newest answer counts. */
    async refresh(read: () => Promise<SettingsCapabilities>, adopt: typeof offer) {
      const own = ++reads;
      const next = await read();
      if (own !== reads) return;
      adopt(next);
      offer(next);
    },
  };
}
