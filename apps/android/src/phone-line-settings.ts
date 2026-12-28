import {
  DEFAULT_PHONE_LINE_SETTINGS,
  E164_PHONE_NUMBER_PATTERN,
  PHONE_LINE_MAX_OWNER_NUMBERS,
  phoneLinePassphraseInputSchema,
  phoneLineSettingsUpdateSchema,
  type PhoneLineAudioBackend,
  type PhoneLineDeviceRole,
  type PhoneLineOutboundDeviceRole,
  type PhoneLineSettings,
  type PhoneLineSettingsUpdate,
} from "@overseer/protocol";
import { phoneLineDraftProblem, readPhoneLineSettings } from "@overseer/ui/phone-line-problem";
import type {
  CompanionModeStatus,
  NativeAudioStatus,
  PhoneLineController,
} from "./phone-line-controller.ts";

export async function finishPhoneSetup(
  settings: PhoneLineSettings,
  here: string,
  storage: Pick<Storage, "getItem" | "removeItem">,
  controller: Pick<PhoneLineController, "configureCompanionMode" | "getNativeAudioStatus">,
) {
  if (storage.getItem("phone-setup") !== here || settings.routing?.choices.length) return;
  storage.removeItem("phone-setup");
  if ((settings.fullLineDeviceId ?? settings.routing?.environmentFullLineDeviceId) === here)
    return "This phone is selected for the full line.";
  if (settings.outboundCompanionDeviceId !== here) return;
  const mode = await controller.configureCompanionMode(true).catch(() => null);
  if (!mode?.companionModeEnabled)
    return "Phone selected. Turn on companion mode in Phone line settings.";
  const audio = await controller.getNativeAudioStatus().catch(() => null);
  if (audio && !audio.available) {
    if (audio.reason === "shizuku_permission_required")
      return "Phone selected. Grant Shizuku permission for call audio.";
    if (audio.reason === "unsupported_device")
      return "Phone selected. This device lacks native call audio.";
    return "Phone selected. Call audio needs Shizuku or privileged access.";
  }
  return "This phone is selected for outgoing calls.";
}

export const PHONE_LINE_AUDIO_BACKEND_OPTIONS: ReadonlyArray<{
  value: PhoneLineAudioBackend;
  label: string;
}> = [
  { value: "auto", label: "Auto (Native if available, else Vocalis)" },
  { value: "native", label: "Native On-Device (Shizuku / Root)" },
  { value: "vocalis", label: "SkyPhone via Vocalis" },
];

export type AndroidNativeAudioPresentation = {
  title: string;
  detail: string;
  tone: "ready" | "action" | "fallback";
  showGrantShizuku: boolean;
};

export function describeAndroidNativeAudioStatus(
  status: NativeAudioStatus | null,
): AndroidNativeAudioPresentation {
  if (status?.available && status.mode === "priv_app") {
    return {
      title: "Native Audio Ready (Root / priv-app)",
      detail:
        "On-device cellular duplex audio is ready directly via priv-app permissions — no USB or Bluetooth bridge required.",
      tone: "ready",
      showGrantShizuku: false,
    };
  }
  if (status?.available && status.mode === "shizuku") {
    return {
      title: "Native Audio Ready (Shizuku)",
      detail:
        "On-device cellular duplex audio is ready via Shizuku — no USB or Bluetooth bridge required.",
      tone: "ready",
      showGrantShizuku: false,
    };
  }
  if (status?.reason === "shizuku_permission_required") {
    return {
      title: "Shizuku Permission Required",
      detail:
        "Shizuku is running on this phone. Grant permission for native on-device call audio, or use SkyPhone via Vocalis (USB/Bluetooth).",
      tone: "action",
      showGrantShizuku: true,
    };
  }
  if (status?.reason === "unsupported_device") {
    return {
      title: "Native audio unavailable — recommend SkyPhone via Vocalis",
      detail:
        "This device does not expose cellular telephony audio routing for native duplex. Use SkyPhone via Vocalis (USB-C / Bluetooth bridge) for call audio.",
      tone: "fallback",
      showGrantShizuku: false,
    };
  }
  return {
    title: "Native audio unavailable — recommend SkyPhone via Vocalis",
    detail:
      "Start Shizuku (or install Overseer as a rooted priv-app) for native on-device call audio, or connect SkyPhone via Vocalis (USB-C / Bluetooth bridge).",
    tone: "fallback",
    showGrantShizuku: false,
  };
}

export type AndroidDeviceModePresentation = {
  title: string;
  detail: string;
  role: PhoneLineDeviceRole;
  companionEnabled: boolean;
};

export function describeAndroidPhoneLineDeviceMode(input: {
  companionStatus: CompanionModeStatus | null;
  currentDeviceId?: string;
  settings: Pick<PhoneLineSettings, "fullLineDeviceId" | "outboundCompanionDeviceId">;
}): AndroidDeviceModePresentation {
  const { companionStatus, currentDeviceId, settings } = input;
  const configuredRole: PhoneLineDeviceRole =
    companionStatus?.deviceRole === "full_line" ||
    (currentDeviceId && settings.fullLineDeviceId === currentDeviceId)
      ? "full_line"
      : companionStatus?.deviceRole === "outbound_companion" ||
          companionStatus?.companionModeEnabled ||
          (currentDeviceId && settings.outboundCompanionDeviceId === currentDeviceId)
        ? "outbound_companion"
        : "disabled";
  if (configuredRole === "full_line") {
    return {
      role: "full_line",
      companionEnabled: false,
      title: "Full Line (ROLE_DIALER)",
      detail:
        "Handles inbound and outbound assistant calls with Overseer as the default phone app.",
    };
  }
  if (configuredRole === "outbound_companion") {
    return {
      role: "outbound_companion",
      companionEnabled: companionStatus?.companionModeEnabled === true,
      title: "Outbound-Only Companion (Shizuku / Root)",
      detail: !companionStatus?.companionModeEnabled
        ? "Assigned to this phone. Enable companion mode here to connect it without changing your dialer."
        : "Keeps your stock Phone app untouched. Handles only Overseer-initiated outbound calls and never intercepts inbound or personal calls.",
    };
  }
  return {
    role: "disabled",
    companionEnabled: false,
    title: "Not assigned to Phone Line",
    detail:
      "Enable Outbound-Only Companion mode below (Shizuku / Root) or assign this phone in Desktop Phone Line settings.",
  };
}

export type AndroidPhoneLinePersonaOption = {
  id: string;
  displayName: string;
  revision: number;
  audience?: "private" | "public";
  voices?: ReadonlyArray<{ id: string; label: string }>;
};

export type AndroidPhoneLineDraft = {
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

export function androidPhoneLinePersonasForPicker(
  personas: readonly AndroidPhoneLinePersonaOption[],
  selectedId?: string,
): AndroidPhoneLinePersonaOption[] {
  const publicOnes = personas.filter((item) => item.audience === "public");
  if (publicOnes.length === 0) return [...personas];
  if (selectedId && !publicOnes.some((item) => item.id === selectedId)) {
    const selected = personas.find((item) => item.id === selectedId);
    if (selected) return [...publicOnes, selected];
  }
  return publicOnes;
}

export function validateAndroidOwnerPhoneNumber(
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

export function buildAndroidPhoneLineUpdate(
  expectedRevision: number,
  draft: AndroidPhoneLineDraft,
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

export function phoneLinePassphrasePlaceholder(hasOwnerPassphrase: boolean): string {
  return hasOwnerPassphrase ? "Configured (leave blank to keep)" : "Set spoken passphrase";
}

export function isPhoneLineConflictError(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  if (code === "HTTP_409" || code === "revision_conflict") return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\b409\b/.test(message) || message.toLowerCase().includes("revision");
}

function labelledControl(text: string, control: HTMLElement): HTMLLabelElement {
  const label = document.createElement("label");
  label.className = "phone-line-field";
  label.textContent = text;
  label.append(control);
  return label;
}

function toggleRow(text: string, input: HTMLInputElement): HTMLLabelElement {
  const label = document.createElement("label");
  label.className = "phone-line-toggle";
  const copy = document.createElement("span");
  copy.textContent = text;
  input.type = "checkbox";
  input.setAttribute("role", "switch");
  label.append(copy, input);
  return label;
}

function settingsCard(id: string, title: string, ...content: HTMLElement[]): HTMLElement {
  const card = document.createElement("section");
  card.className = "phone-line-card";
  card.setAttribute("aria-labelledby", id);
  const heading = document.createElement("h3");
  heading.id = id;
  heading.textContent = title;
  card.append(heading, ...content);
  return card;
}

function statusBlock() {
  const box = document.createElement("div");
  box.className = "phone-audio-status";
  box.setAttribute("role", "status");
  const title = document.createElement("strong");
  title.className = "phone-audio-status__title";
  const detail = document.createElement("p");
  detail.className = "phone-audio-status__detail";
  box.append(title, detail);
  return {
    box,
    show(state: { title: string; detail: string }, tone: AndroidNativeAudioPresentation["tone"]) {
      box.dataset.tone = tone;
      title.textContent = state.title;
      detail.textContent = state.detail;
    },
  };
}

export async function renderAndroidPhoneLineSettings(options: {
  root: HTMLElement;
  resultOutput: HTMLElement;
  personas: readonly AndroidPhoneLinePersonaOption[];
  currentDeviceId?: string;
  enhance?(form: HTMLFormElement): void;
  get(): Promise<unknown>;
  put(body: PhoneLineSettingsUpdate): Promise<unknown>;
  getNativeAudioStatus?: () => Promise<NativeAudioStatus | null>;
  requestShizukuPermission?: () => Promise<NativeAudioStatus | null>;
  getCompanionStatus?: () => Promise<CompanionModeStatus | null>;
  configureCompanionMode?: (enabled: boolean) => Promise<CompanionModeStatus | null>;
  configureAllowBluetoothListenIn?: (allow: boolean) => Promise<unknown>;
}): Promise<((saved: PhoneLineSettings) => void) | undefined> {
  const { root, resultOutput, personas } = options;
  let current: PhoneLineSettings;
  let nativeAudioStatus: NativeAudioStatus | null = null;
  let companionStatus: CompanionModeStatus | null = null;
  try {
    current = readPhoneLineSettings(await options.get());
  } catch (error) {
    root.replaceChildren();
    resultOutput.textContent =
      error instanceof Error
        ? `Phone line settings unavailable: ${error.message}`
        : "Phone line settings unavailable.";
    return;
  }
  if (options.getNativeAudioStatus) {
    nativeAudioStatus = await options.getNativeAudioStatus().catch(() => null);
  }
  if (options.getCompanionStatus) {
    companionStatus = await options.getCompanionStatus().catch(() => null);
  }

  let ownerNumbers = [...current.ownerPhoneNumbers];
  let busy = false;
  let refreshStatus: () => void;

  const setResult = (text: string, isError = false) => {
    resultOutput.textContent = text;
    resultOutput.dataset.error = isError ? "true" : "false";
  };

  const render = () => {
    const initial = current;
    root.replaceChildren();
    const form = document.createElement("form");
    form.id = "android-phone-line-form";
    form.className = "phone-line-form";
    form.setAttribute("aria-label", "Phone line");

    const buildPersonaAndVoice = (
      personaLabel: string,
      voiceLabel: string,
      selectedPersonaId: string,
      selectedVoice: string | null,
    ) => {
      const personaSelect = document.createElement("select");
      const choices = androidPhoneLinePersonasForPicker(personas, selectedPersonaId);
      for (const item of choices) {
        personaSelect.add(
          new Option(
            `${item.displayName} · r${item.revision}`,
            item.id,
            item.id === selectedPersonaId,
            item.id === selectedPersonaId,
          ),
        );
      }
      if (choices.length === 0) {
        personaSelect.add(new Option(selectedPersonaId, selectedPersonaId, true, true));
      }
      personaSelect.dataset.selectKind = "persona";
      const voiceSelect = document.createElement("select");
      voiceSelect.dataset.selectKind = "voice";
      const voiceField = labelledControl(voiceLabel, voiceSelect);
      const syncVoices = (preferred?: string | null) => {
        const persona = personas.find((item) => item.id === personaSelect.value);
        const voices = persona?.voices;
        voiceSelect.dataset.personaId = personaSelect.value;
        voiceSelect.replaceChildren();
        if (voices && voices.length > 1) {
          for (const voice of voices) voiceSelect.add(new Option(voice.label, voice.id));
          voiceSelect.value =
            preferred && voices.some((voice) => voice.id === preferred) ? preferred : voices[0]!.id;
          voiceField.hidden = false;
        } else {
          voiceField.hidden = true;
        }
      };
      personaSelect.addEventListener("change", () => {
        syncVoices(null);
        setResult("");
      });
      syncVoices(selectedVoice);
      return {
        personaSelect,
        voiceSelect,
        voiceField,
        personaField: labelledControl(personaLabel, personaSelect),
      };
    };

    const inbound = buildPersonaAndVoice(
      "Inbound public persona",
      "Inbound voice",
      current.inboundPersonaId,
      current.inboundVoice,
    );
    const outbound = buildPersonaAndVoice(
      "Outbound persona",
      "Outbound voice",
      current.outboundPersonaId,
      current.outboundVoice,
    );

    const martaSurname = document.createElement("input");
    martaSurname.type = "text";
    martaSurname.maxLength = 64;
    martaSurname.required = true;
    martaSurname.value = current.martaSurname;

    const kateSurname = document.createElement("input");
    kateSurname.type = "text";
    kateSurname.maxLength = 64;
    kateSurname.required = true;
    kateSurname.value = current.kateSurname;

    const numbersGroup = document.createElement("div");
    numbersGroup.className = "phone-line-field-group";
    const numbersLabel = document.createElement("span");
    numbersLabel.className = "phone-line-field-label";
    numbersLabel.textContent = "Owner phone numbers (E.164)";
    const numbersList = document.createElement("ul");
    numbersList.className = "phone-number-list";
    const renderNumbers = () => {
      numbersList.replaceChildren();
      if (ownerNumbers.length === 0) {
        const empty = document.createElement("li");
        empty.className = "phone-number-item phone-number-item--empty";
        empty.textContent = "No owner numbers configured.";
        numbersList.append(empty);
        return;
      }
      for (const entry of ownerNumbers) {
        const li = document.createElement("li");
        li.className = "phone-number-item";
        const code = document.createElement("code");
        code.textContent = entry;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "Remove";
        remove.setAttribute("aria-label", `Remove ${entry}`);
        remove.disabled = busy;
        remove.addEventListener("click", () => {
          const index = ownerNumbers.indexOf(entry);
          ownerNumbers = ownerNumbers.filter((item) => item !== entry);
          renderNumbers();
          const rest = numbersList.querySelectorAll("button");
          (rest[Math.min(index, rest.length - 1)] ?? addButton).focus();
        });
        li.append(code, remove);
        numbersList.append(li);
      }
    };

    const addRow = document.createElement("div");
    addRow.className = "phone-number-add";
    const numberInput = document.createElement("input");
    numberInput.type = "tel";
    numberInput.inputMode = "tel";
    numberInput.placeholder = "+34669910242";
    numberInput.autocomplete = "off";
    numberInput.setAttribute("aria-label", "Add owner phone number");
    const numberProblem = document.createElement("p");
    numberProblem.id = "android-phone-number-problem";
    numberProblem.className = "phone-line-problem";
    numberProblem.setAttribute("role", "alert");
    numberProblem.hidden = true;
    const showNumberProblem = (text: string) => {
      numberProblem.textContent = text;
      numberProblem.hidden = !text;
      if (text) {
        numberInput.setAttribute("aria-invalid", "true");
        numberInput.setAttribute("aria-describedby", numberProblem.id);
      } else {
        numberInput.removeAttribute("aria-invalid");
        numberInput.removeAttribute("aria-describedby");
      }
    };
    numberInput.addEventListener("input", () => showNumberProblem(""));
    const addButton = document.createElement("button");
    addButton.type = "button";
    addButton.textContent = "Add";
    addButton.addEventListener("click", () => {
      const checked = validateAndroidOwnerPhoneNumber(numberInput.value, ownerNumbers);
      if (!checked.ok) {
        showNumberProblem(checked.reason);
        numberInput.focus();
        return;
      }
      ownerNumbers = checked.next;
      numberInput.value = "";
      showNumberProblem("");
      renderNumbers();
      setResult("");
    });
    numberInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      addButton.click();
    });
    renderNumbers();
    addRow.append(numberInput, addButton);
    numbersGroup.append(numbersLabel, numbersList, addRow, numberProblem);

    const passphraseGroup = document.createElement("div");
    passphraseGroup.className = "phone-line-field-group";
    const passphraseLabel = document.createElement("label");
    passphraseLabel.className = "phone-line-field-label";
    passphraseLabel.htmlFor = "android-phone-passphrase";
    passphraseLabel.textContent = "Owner spoken passphrase";
    const passphraseRow = document.createElement("div");
    passphraseRow.className = "phone-passphrase-row";
    const passphraseInput = document.createElement("input");
    passphraseInput.id = "android-phone-passphrase";
    passphraseInput.type = "password";
    passphraseInput.maxLength = 128;
    passphraseInput.autocomplete = "new-password";
    passphraseInput.placeholder = phoneLinePassphrasePlaceholder(current.hasOwnerPassphrase);
    const clearButton = document.createElement("button");
    clearButton.type = "button";
    clearButton.className = "danger";
    clearButton.textContent = "Clear";
    clearButton.hidden = !current.hasOwnerPassphrase;
    passphraseRow.append(passphraseInput, clearButton);
    passphraseGroup.append(passphraseLabel, passphraseRow);

    const bypassInput = document.createElement("input");
    bypassInput.checked = current.ownerNumberTestBypass;

    const paCalendarName = document.createElement("input");
    paCalendarName.type = "text";
    paCalendarName.maxLength = 120;
    paCalendarName.required = true;
    paCalendarName.value = current.paCalendarName;

    const ringDelay = document.createElement("input");
    ringDelay.type = "number";
    ringDelay.min = "0";
    ringDelay.max = "10";
    ringDelay.step = "1";
    ringDelay.required = true;
    ringDelay.value = String(current.answerRingDelay);

    const deviceStatus = statusBlock();
    const companionInput = document.createElement("input");
    companionInput.id = "android-phone-companion-mode";
    const companionToggle = toggleRow("Outbound-Only Companion (Shizuku / Root)", companionInput);
    companionToggle.hidden = !options.configureCompanionMode;
    const showDeviceMode = () => {
      const mode = describeAndroidPhoneLineDeviceMode({
        companionStatus,
        currentDeviceId: options.currentDeviceId,
        settings: current,
      });
      deviceStatus.show(mode, mode.role === "disabled" ? "fallback" : "ready");
      companionInput.checked = mode.companionEnabled;
      companionInput.disabled =
        busy || mode.role === "full_line" || !options.configureCompanionMode;
    };
    showDeviceMode();
    companionInput.addEventListener("change", () => {
      if (!options.configureCompanionMode || busy) return;
      const nextEnabled = companionInput.checked;
      companionInput.disabled = true;
      void options
        .configureCompanionMode(nextEnabled)
        .then((nextStatus) => {
          companionStatus = nextStatus;
          setResult(
            nextEnabled
              ? "Outbound-Only Companion mode enabled (stock dialer untouched)."
              : "Outbound-Only Companion mode disabled.",
          );
        })
        .catch((error) => {
          setResult(
            error instanceof Error ? error.message : "Could not update companion mode.",
            true,
          );
        })
        .finally(() => refreshStatus());
    });

    const audioStatus = statusBlock();
    const grantShizukuButton = document.createElement("button");
    grantShizukuButton.type = "button";
    grantShizukuButton.className = "phone-audio-status__action";
    grantShizukuButton.textContent = "Grant Shizuku Permission";
    const showAudioStatus = () => {
      const presentation = describeAndroidNativeAudioStatus(nativeAudioStatus);
      audioStatus.show(presentation, presentation.tone);
      grantShizukuButton.hidden =
        !presentation.showGrantShizuku || !options.requestShizukuPermission;
      grantShizukuButton.disabled = busy;
    };
    showAudioStatus();
    refreshStatus = () => {
      showDeviceMode();
      showAudioStatus();
    };
    grantShizukuButton.addEventListener("click", () => {
      if (!options.requestShizukuPermission || busy) return;
      grantShizukuButton.disabled = true;
      void options
        .requestShizukuPermission()
        .then((nextStatus) => {
          nativeAudioStatus = nextStatus;
          setResult("");
        })
        .catch((error) => {
          setResult(
            error instanceof Error ? error.message : "Could not request Shizuku permission.",
            true,
          );
        })
        .finally(() => refreshStatus());
    });

    const audioBackendSelect = document.createElement("select");
    audioBackendSelect.id = "android-phone-audio-backend";
    for (const choice of PHONE_LINE_AUDIO_BACKEND_OPTIONS) {
      audioBackendSelect.add(
        new Option(
          choice.label,
          choice.value,
          choice.value === current.audioBackend,
          choice.value === current.audioBackend,
        ),
      );
    }

    const bluetoothListenInInput = document.createElement("input");
    bluetoothListenInInput.id = "android-phone-allow-bluetooth-listen-in";
    bluetoothListenInInput.checked = current.allowBluetoothListenIn;
    const bluetoothListenIn = document.createElement("div");
    bluetoothListenIn.className = "phone-line-toggle-group";
    const bluetoothListenInHint = document.createElement("small");
    bluetoothListenInHint.id = "android-phone-bluetooth-hint";
    bluetoothListenInHint.className = "settings-note";
    bluetoothListenInHint.textContent =
      "Off (default) keeps assistant calls off Bluetooth so earbuds and watch stay free. Turn on to passively listen in while your mic stays muted.";
    bluetoothListenInInput.setAttribute("aria-describedby", bluetoothListenInHint.id);
    bluetoothListenIn.append(
      toggleRow("Allow Bluetooth listen-in", bluetoothListenInInput),
      bluetoothListenInHint,
    );

    const saveButton = document.createElement("button");
    saveButton.type = "submit";
    saveButton.className = "button--primary";
    saveButton.textContent = "Apply phone line";

    const readDraft = (): AndroidPhoneLineDraft => {
      const parsedDelay = Number.parseInt(ringDelay.value, 10);
      return {
        inboundPersonaId: inbound.personaSelect.value,
        inboundVoice:
          !inbound.voiceField.hidden && inbound.voiceSelect.value
            ? inbound.voiceSelect.value
            : null,
        outboundPersonaId: outbound.personaSelect.value,
        outboundVoice:
          !outbound.voiceField.hidden && outbound.voiceSelect.value
            ? outbound.voiceSelect.value
            : null,
        martaSurname: martaSurname.value,
        kateSurname: kateSurname.value,
        ownerPhoneNumbers: [...ownerNumbers],
        ownerNumberTestBypass: bypassInput.checked,
        paCalendarName: paCalendarName.value,
        paCalendarId: current.paCalendarId,
        answerRingDelay: Number.isNaN(parsedDelay) ? -1 : parsedDelay,
        audioBackend: audioBackendSelect.value as PhoneLineAudioBackend,
        fullLineDeviceId: current.fullLineDeviceId,
        outboundCompanionDeviceId: current.outboundCompanionDeviceId,
        defaultOutboundDeviceRole: current.defaultOutboundDeviceRole,
        allowBluetoothListenIn: bluetoothListenInInput.checked,
        passphraseInput: passphraseInput.value,
      };
    };

    const setControlsDisabled = (disabled: boolean) => {
      for (const control of [
        inbound.personaSelect,
        inbound.voiceSelect,
        outbound.personaSelect,
        outbound.voiceSelect,
        martaSurname,
        kateSurname,
        numberInput,
        addButton,
        passphraseInput,
        clearButton,
        bypassInput,
        paCalendarName,
        ringDelay,
        audioBackendSelect,
        bluetoothListenInInput,
        saveButton,
      ]) {
        control.disabled = disabled;
      }
      refreshStatus();
      for (const removeButton of numbersList.querySelectorAll("button")) {
        removeButton.disabled = disabled;
      }
    };

    const submit = async (clearPassphrase = false) => {
      if (busy) return;
      let payload: PhoneLineSettingsUpdate;
      try {
        payload = buildAndroidPhoneLineUpdate(current.revision, readDraft(), { clearPassphrase });
        // A phone choice can skip revisions. Preserve edits made elsewhere to untouched fields.
        if (initial !== current) {
          for (const key of Object.keys(payload) as (keyof PhoneLineSettingsUpdate)[]) {
            if (key === "expectedRevision" || key === "ownerPassphrase") continue;
            const before = JSON.stringify(initial[key]);
            const saved = JSON.stringify(current[key]);
            const draft = JSON.stringify(payload[key]);
            if (before === saved || draft === saved) continue;
            if (draft !== before) {
              setResult(
                "This setting also changed elsewhere. Reopen Phone line settings to review it.",
                true,
              );
              return;
            }
            Object.assign(payload, { [key]: current[key] });
          }
        }
      } catch (error) {
        setResult(phoneLineDraftProblem(error), true);
        return;
      }
      const hadFocus = form.contains(document.activeElement);
      busy = true;
      setControlsDisabled(true);
      setResult(clearPassphrase ? "Clearing passphrase…" : "Saving…");
      let shouldRerender = false;
      try {
        current = readPhoneLineSettings(await options.put(payload));
        if (options.configureAllowBluetoothListenIn) {
          void options
            .configureAllowBluetoothListenIn(current.allowBluetoothListenIn)
            .catch(() => undefined);
        }
        ownerNumbers = [...current.ownerPhoneNumbers];
        shouldRerender = true;
        setResult(
          clearPassphrase
            ? "Passphrase cleared."
            : payload.ownerPassphrase !== undefined
              ? "Phone line saved · Passphrase updated."
              : "Phone line saved.",
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : "Phone line update failed.";
        if (isPhoneLineConflictError(error)) {
          try {
            current = readPhoneLineSettings(await options.get());
            ownerNumbers = [...current.ownerPhoneNumbers];
            shouldRerender = true;
          } catch {
            // Keep prior state if refresh fails.
          }
          setResult("Changed elsewhere; review Phone Line settings and try again.", true);
        } else {
          setResult(message, true);
        }
      } finally {
        busy = false;
        if (shouldRerender) {
          render();
        } else {
          setControlsDisabled(false);
        }
        // Disabling or replacing the pressed button drops keyboard focus to the page.
        if (hadFocus && document.activeElement === document.body)
          root.querySelector<HTMLElement>("button[type=submit]")?.focus({ preventScroll: true });
      }
    };

    clearButton.addEventListener("click", () => {
      void submit(true);
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void submit(false);
    });

    form.append(
      settingsCard("android-phone-device-title", "This phone", deviceStatus.box, companionToggle),
      settingsCard(
        "android-phone-audio-title",
        "Call audio",
        audioStatus.box,
        grantShizukuButton,
        labelledControl("Call audio backend", audioBackendSelect),
        bluetoothListenIn,
      ),
      settingsCard(
        "android-phone-personas-title",
        "Personas & identity",
        inbound.personaField,
        inbound.voiceField,
        outbound.personaField,
        outbound.voiceField,
        labelledControl("Marta surname", martaSurname),
        labelledControl("Kate surname", kateSurname),
      ),
      settingsCard(
        "android-phone-security-title",
        "Owner verification & testing",
        numbersGroup,
        passphraseGroup,
        toggleRow("Treat owner number as external caller (test mode)", bypassInput),
      ),
      settingsCard(
        "android-phone-answering-title",
        "Answering & calendar",
        labelledControl("Answer ring delay (rings)", ringDelay),
        labelledControl("PA Calendar name", paCalendarName),
      ),
      saveButton,
    );
    root.append(form);
    options.enhance?.(form);
  };

  render();
  return (saved) => {
    if (saved.revision <= current.revision) return;
    current = saved;
    refreshStatus();
  };
}
