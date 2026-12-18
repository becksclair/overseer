import {
  E164_PHONE_NUMBER_PATTERN,
  PHONE_LINE_MAX_OWNER_NUMBERS,
  phoneLinePassphraseInputSchema,
  phoneLineSettingsSchema,
  phoneLineSettingsUpdateSchema,
  type PhoneLineSettings,
  type PhoneLineSettingsUpdate,
} from "@overseer/protocol";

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

export function androidPrivatePersonasForPicker(
  personas: readonly AndroidPhoneLinePersonaOption[],
  selectedId?: string,
): AndroidPhoneLinePersonaOption[] {
  const privateOnes = personas.filter(
    (item) => item.audience !== "public" || item.id === selectedId,
  );
  return privateOnes.length > 0 ? privateOnes : [...personas];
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
  label.textContent = text;
  label.append(control);
  return label;
}

export async function renderAndroidPhoneLineSettings(options: {
  root: HTMLElement;
  resultOutput: HTMLElement;
  personas: readonly AndroidPhoneLinePersonaOption[];
  get(): Promise<unknown>;
  put(body: PhoneLineSettingsUpdate): Promise<unknown>;
}): Promise<void> {
  const { root, resultOutput, personas } = options;
  let current: PhoneLineSettings;
  try {
    current = phoneLineSettingsSchema.parse(await options.get());
  } catch (error) {
    root.replaceChildren();
    resultOutput.textContent =
      error instanceof Error
        ? `Phone line settings unavailable: ${error.message}`
        : "Phone line settings unavailable.";
    return;
  }

  let ownerNumbers = [...current.ownerPhoneNumbers];
  let busy = false;

  const setResult = (text: string, isError = false) => {
    resultOutput.textContent = text;
    resultOutput.dataset.error = isError ? "true" : "false";
  };

  const render = () => {
    root.replaceChildren();
    const section = document.createElement("section");
    section.className = "phone-line-card";
    section.setAttribute("aria-labelledby", "android-phone-line-title");

    const heading = document.createElement("h3");
    heading.id = "android-phone-line-title";
    heading.textContent = "Phone Line";
    section.append(heading);

    const form = document.createElement("form");
    form.id = "android-phone-line-form";
    form.className = "settings-form";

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
      const voiceSelect = document.createElement("select");
      const voiceField = labelledControl(voiceLabel, voiceSelect);
      const syncVoices = (preferred?: string | null) => {
        const persona = personas.find((item) => item.id === personaSelect.value);
        const voices = persona?.voices;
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
        remove.disabled = busy;
        remove.addEventListener("click", () => {
          ownerNumbers = ownerNumbers.filter((item) => item !== entry);
          renderNumbers();
        });
        li.append(code, remove);
        numbersList.append(li);
      }
    };
    renderNumbers();

    const addRow = document.createElement("div");
    addRow.className = "phone-number-add";
    const numberInput = document.createElement("input");
    numberInput.type = "tel";
    numberInput.inputMode = "tel";
    numberInput.placeholder = "+34669910242";
    numberInput.autocomplete = "off";
    const addButton = document.createElement("button");
    addButton.type = "button";
    addButton.textContent = "Add";
    addButton.addEventListener("click", () => {
      const checked = validateAndroidOwnerPhoneNumber(numberInput.value, ownerNumbers);
      if (!checked.ok) {
        setResult(checked.reason, true);
        return;
      }
      ownerNumbers = checked.next;
      numberInput.value = "";
      renderNumbers();
      setResult("");
    });
    addRow.append(numberInput, addButton);
    numbersGroup.append(numbersLabel, numbersList, addRow);

    const passphraseGroup = document.createElement("div");
    passphraseGroup.className = "phone-line-field-group";
    const passphraseLabel = document.createElement("label");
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

    const bypassLabel = document.createElement("label");
    bypassLabel.className = "phone-line-toggle";
    const bypassText = document.createElement("span");
    bypassText.textContent = "Treat owner number as external caller (test mode)";
    const bypassInput = document.createElement("input");
    bypassInput.type = "checkbox";
    bypassInput.checked = current.ownerNumberTestBypass;
    bypassLabel.append(bypassText, bypassInput);

    const paCalendarName = document.createElement("input");
    paCalendarName.type = "text";
    paCalendarName.maxLength = 128;
    paCalendarName.required = true;
    paCalendarName.value = current.paCalendarName;

    const ringDelay = document.createElement("input");
    ringDelay.type = "number";
    ringDelay.min = "0";
    ringDelay.max = "10";
    ringDelay.step = "1";
    ringDelay.required = true;
    ringDelay.value = String(current.answerRingDelay);

    const saveButton = document.createElement("button");
    saveButton.type = "submit";
    saveButton.textContent = "Save phone line";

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
        saveButton,
      ]) {
        control.disabled = disabled;
      }
      for (const removeButton of numbersList.querySelectorAll("button")) {
        removeButton.disabled = disabled;
      }
    };

    const submit = async (clearPassphrase = false) => {
      if (busy) return;
      let payload: PhoneLineSettingsUpdate;
      try {
        payload = buildAndroidPhoneLineUpdate(current.revision, readDraft(), { clearPassphrase });
      } catch (error) {
        setResult(
          error instanceof Error ? error.message : "Check Phone Line settings and try again.",
          true,
        );
        return;
      }
      busy = true;
      setControlsDisabled(true);
      setResult(clearPassphrase ? "Clearing passphrase…" : "Saving…");
      let shouldRerender = false;
      try {
        current = phoneLineSettingsSchema.parse(await options.put(payload));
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
            current = phoneLineSettingsSchema.parse(await options.get());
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
      inbound.personaField,
      inbound.voiceField,
      outbound.personaField,
      outbound.voiceField,
      labelledControl("Marta surname", martaSurname),
      labelledControl("Kate surname", kateSurname),
      numbersGroup,
      passphraseGroup,
      bypassLabel,
      labelledControl("PA Calendar name", paCalendarName),
      labelledControl("Answer ring delay (rings)", ringDelay),
      saveButton,
    );
    section.append(form);
    root.append(section);
  };

  render();
}
