import {
  DEFAULT_PHONE_LINE_SETTINGS,
  E164_PHONE_NUMBER_PATTERN,
  PHONE_LINE_MAX_OWNER_NUMBERS,
  phoneLinePassphraseInputSchema,
  phoneLineSettingsUpdateSchema,
  type PersonaVoiceOption,
  type PhoneLineAudioBackend,
  type PhoneLineOutboundDeviceRole,
  type PhoneLineSettings,
  type PhoneLineSettingsUpdate,
} from "@overseer/protocol";
import { phoneLineDraftProblem, readPhoneLineSettings } from "@overseer/ui/phone-line-problem";

type ControlResponse =
  | { available: true; body: unknown }
  | { available: false; reason: string; code?: string };

export type PhoneLinePersonaOption = {
  id: string;
  displayName: string;
  revision: number;
  audience?: "private" | "public";
  voices?: readonly PersonaVoiceOption[];
};

export type PhoneLineDraft = {
  inboundPersonaId: string;
  inboundVoice: string | null;
  outboundPersonaId: string;
  outboundVoice: string | null;
  martaSurname: string;
  kateSurname: string;
  ownerPhoneNumbers: string[];
  ownerNumberTestBypass: boolean;
  paCalendarName: string;
  paCalendarId: string | null;
  answerRingDelay: number;
  audioBackend?: PhoneLineAudioBackend;
  fullLineDeviceId?: string | null;
  outboundCompanionDeviceId?: string | null;
  defaultOutboundDeviceRole?: PhoneLineOutboundDeviceRole;
  allowBluetoothListenIn?: boolean;
  passphraseInput: string;
};

export interface PhoneLineSettingsView {
  setting: PhoneLineSettings;
  busy: boolean;
  passphrasePlaceholder: string;
  showClearPassphrase: boolean;
}

export function phoneLinePersonasForPicker(
  personas: readonly PhoneLinePersonaOption[],
  selectedId?: string,
): PhoneLinePersonaOption[] {
  const publicOnes = personas.filter((item) => item.audience === "public");
  if (publicOnes.length === 0) return [...personas];
  if (selectedId && !publicOnes.some((item) => item.id === selectedId)) {
    const selected = personas.find((item) => item.id === selectedId);
    if (selected) return [...publicOnes, selected];
  }
  return publicOnes;
}

export function privatePersonasForPicker(
  personas: readonly PhoneLinePersonaOption[],
  selectedId?: string,
): PhoneLinePersonaOption[] {
  const privateOnes = personas.filter(
    (item) => item.audience !== "public" || item.id === selectedId,
  );
  return privateOnes.length > 0 ? privateOnes : [...personas];
}

/**
 * Preserves an already-selected Phone Line persona/voice draft when the persona catalog reloads
 * after the form is interactive, falling back to the server snapshot when the control has not
 * been initialized or when the voice picker was hidden before voice options arrived.
 */
export function resolvePhoneLinePickerSelection(
  currentPersonaValue: string,
  currentVoiceValue: string,
  voiceFieldHidden: boolean,
  fallbackPersonaId: string,
  fallbackVoice: string | null,
): { personaId: string; voice: string | null } {
  const personaId = currentPersonaValue || fallbackPersonaId;
  const personaChangedFromSnapshot = personaId !== fallbackPersonaId;
  const voice =
    !voiceFieldHidden && currentVoiceValue
      ? currentVoiceValue
      : personaChangedFromSnapshot
        ? null
        : fallbackVoice;
  return { personaId, voice };
}

export function validateNewOwnerPhoneNumber(
  raw: string,
  existing: readonly string[],
): { ok: true; value: string; next: string[] } | { ok: false; reason: string } {
  const value = raw.trim();
  if (!E164_PHONE_NUMBER_PATTERN.test(value)) {
    return {
      ok: false,
      reason: "Enter a strict E.164 phone number starting with + (for example +34669910242).",
    };
  }
  if (existing.includes(value)) {
    return { ok: false, reason: `${value} is already in the owner numbers list.` };
  }
  if (existing.length >= PHONE_LINE_MAX_OWNER_NUMBERS) {
    return {
      ok: false,
      reason: `At most ${PHONE_LINE_MAX_OWNER_NUMBERS} owner phone numbers are allowed.`,
    };
  }
  return { ok: true, value, next: [...existing, value] };
}

export function phoneLineSettingsView(
  setting: PhoneLineSettings,
  busy = false,
): PhoneLineSettingsView {
  return {
    setting,
    busy,
    passphrasePlaceholder: setting.hasOwnerPassphrase
      ? "Configured (leave blank to keep)"
      : "Set spoken passphrase",
    showClearPassphrase: setting.hasOwnerPassphrase,
  };
}

export function buildPhoneLineUpdatePayload(
  expectedRevision: number,
  draft: PhoneLineDraft,
  options: { clearPassphrase?: boolean } = {},
): PhoneLineSettingsUpdate {
  const trimmedPassphrase = draft.passphraseInput.trim();
  const ownerPassphrase = options.clearPassphrase
    ? null
    : trimmedPassphrase.length > 0
      ? phoneLinePassphraseInputSchema.parse(trimmedPassphrase)
      : undefined;
  return phoneLineSettingsUpdateSchema.parse({
    expectedRevision,
    inboundPersonaId: draft.inboundPersonaId,
    inboundVoice: draft.inboundVoice,
    outboundPersonaId: draft.outboundPersonaId,
    outboundVoice: draft.outboundVoice,
    martaSurname: draft.martaSurname,
    kateSurname: draft.kateSurname,
    ownerPhoneNumbers: draft.ownerPhoneNumbers,
    ownerNumberTestBypass: draft.ownerNumberTestBypass,
    paCalendarName: draft.paCalendarName,
    paCalendarId: draft.paCalendarId,
    answerRingDelay: draft.answerRingDelay,
    audioBackend: draft.audioBackend ?? DEFAULT_PHONE_LINE_SETTINGS.audioBackend,
    ...(draft.fullLineDeviceId !== undefined ? { fullLineDeviceId: draft.fullLineDeviceId } : {}),
    ...(draft.outboundCompanionDeviceId !== undefined
      ? { outboundCompanionDeviceId: draft.outboundCompanionDeviceId }
      : {}),
    ...(draft.defaultOutboundDeviceRole !== undefined
      ? { defaultOutboundDeviceRole: draft.defaultOutboundDeviceRole }
      : {}),
    ...(draft.allowBluetoothListenIn !== undefined
      ? { allowBluetoothListenIn: draft.allowBluetoothListenIn }
      : {}),
    ...(ownerPassphrase !== undefined ? { ownerPassphrase } : {}),
  });
}

/** Loads and updates the daemon's Phone Line settings with optimistic revision handling. */
export function phoneLineSettingsForm(io: {
  get(): Promise<ControlResponse>;
  put(body: PhoneLineSettingsUpdate): Promise<ControlResponse>;
  render(view: PhoneLineSettingsView): void;
  setBusy?(busy: boolean): void;
  note(text: string, isError?: boolean): void;
  clearPassphraseInput(): void;
}) {
  let current: PhoneLineSettings | undefined;
  let saving = false;
  let edited = false;
  let epoch = 0;

  const show = (body: unknown, busy = false): PhoneLineSettings => {
    const setting = readPhoneLineSettings(body);
    current = setting;
    edited = false;
    io.render(phoneLineSettingsView(setting, busy));
    return setting;
  };

  const applyBusy = (busy: boolean) => {
    if (io.setBusy) {
      io.setBusy(busy);
    } else if (current) {
      io.render(phoneLineSettingsView(current, busy));
    }
  };

  async function loadInternal(allowDuringSave: boolean): Promise<PhoneLineSettings | undefined> {
    const loadEpoch = ++epoch;
    const result = await io.get();
    if (loadEpoch !== epoch || (saving && !allowDuringSave)) return undefined;
    if (!result.available) throw new Error(result.reason);
    const setting = show(result.body, false);
    io.clearPassphraseInput();
    io.note("", false);
    return setting;
  }

  async function load(): Promise<PhoneLineSettings | undefined> {
    // Panel navigation refreshes the form. Keep a draft and its original revision
    // together, even if a refresh was in flight when the user began editing.
    if (saving || edited) return undefined;
    return loadInternal(false);
  }

  async function submitUpdate(
    draft: PhoneLineDraft,
    options: { clearPassphrase?: boolean } = {},
  ): Promise<PhoneLineSettings | undefined> {
    if (!current || saving) return undefined;
    let payload: PhoneLineSettingsUpdate;
    try {
      payload = buildPhoneLineUpdatePayload(current.revision, draft, options);
    } catch (error) {
      io.note(phoneLineDraftProblem(error), true);
      return undefined;
    }
    epoch += 1;
    saving = true;
    applyBusy(true);
    io.note(options.clearPassphrase ? "Clearing passphrase…" : "Saving…", false);
    try {
      const result = await io.put(payload);
      if (result.available) {
        const saved = show(result.body, false);
        io.clearPassphraseInput();
        io.note(
          options.clearPassphrase
            ? "Passphrase cleared."
            : payload.ownerPassphrase !== undefined
              ? "Saved · Passphrase updated."
              : "Saved.",
          false,
        );
        return saved;
      }
      if (result.code === "revision_conflict") {
        await loadInternal(true);
        io.note("Changed elsewhere; review the current Phone Line settings and try again.", true);
        return undefined;
      }
      applyBusy(false);
      io.note(result.reason, true);
      return undefined;
    } finally {
      saving = false;
      applyBusy(false);
    }
  }

  return {
    current: () => current,
    edit() {
      if (!current || saving || edited) return false;
      epoch++;
      edited = true;
      return true;
    },
    discard() {
      if (!current || saving) return;
      edited = false;
      io.render(phoneLineSettingsView(current, false));
      io.clearPassphraseInput();
      io.note("", false);
    },
    load,
    save: (draft: PhoneLineDraft) => submitUpdate(draft),
    clearPassphrase: (draft: PhoneLineDraft) => submitUpdate(draft, { clearPassphrase: true }),
  };
}
