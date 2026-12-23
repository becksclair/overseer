import { describe, expect, test } from "bun:test";
import type { PhoneLineSettings, PhoneLineSettingsUpdate } from "@overseer/protocol";
import {
  buildPhoneLineUpdatePayload,
  phoneLinePersonasForPicker,
  phoneLineSettingsForm,
  phoneLineSettingsView,
  privatePersonasForPicker,
  resolvePhoneLinePickerSelection,
  validateNewOwnerPhoneNumber,
  type PhoneLineDraft,
  type PhoneLinePersonaOption,
  type PhoneLineSettingsView,
} from "./phone-line-settings-form.ts";

const read = (path: string) => Bun.file(new URL(path, import.meta.url)).text();

const personas: PhoneLinePersonaOption[] = [
  {
    id: "marta-public",
    displayName: "Marta (Public)",
    revision: 1,
    audience: "public",
    voices: [
      { id: "voice_default", label: "Madrid Viva" },
      { id: "voice_alt", label: "Norte Clara" },
    ],
  },
  { id: "kate-public", displayName: "Kate (Public)", revision: 1, audience: "public" },
  { id: "sky", displayName: "Kate", revision: 10 },
  { id: "marta", displayName: "Marta", revision: 1 },
];

const baseSetting = (overrides: Partial<PhoneLineSettings> = {}): PhoneLineSettings => ({
  revision: 1,
  inboundPersonaId: "marta-public",
  inboundVoice: null,
  outboundPersonaId: "marta-public",
  outboundVoice: null,
  martaSurname: "Serrano",
  kateSurname: "Vance",
  ownerPhoneNumbers: ["+34669910242"],
  ownerNumberTestBypass: false,
  paCalendarName: "PA Calendar",
  paCalendarId: null,
  answerRingDelay: 2,
  audioBackend: "auto",
  fullLineDeviceId: null,
  outboundCompanionDeviceId: null,
  defaultOutboundDeviceRole: "auto",
  allowBluetoothListenIn: false,
  hasOwnerPassphrase: false,
  ...overrides,
});

const baseDraft = (overrides: Partial<PhoneLineDraft> = {}): PhoneLineDraft => ({
  inboundPersonaId: "marta-public",
  inboundVoice: null,
  outboundPersonaId: "marta-public",
  outboundVoice: null,
  martaSurname: "Serrano",
  kateSurname: "Vance",
  ownerPhoneNumbers: ["+34669910242"],
  ownerNumberTestBypass: false,
  paCalendarName: "PA Calendar",
  paCalendarId: null,
  answerRingDelay: 2,
  passphraseInput: "",
  ...overrides,
});

describe("phone line persona pickers", () => {
  test("phoneLinePersonasForPicker prefers public personas and keeps a selected non-public one", () => {
    expect(phoneLinePersonasForPicker(personas).map((item) => item.id)).toEqual([
      "marta-public",
      "kate-public",
    ]);
    expect(phoneLinePersonasForPicker(personas, "marta-public").map((item) => item.id)).toEqual([
      "marta-public",
      "kate-public",
    ]);
    expect(phoneLinePersonasForPicker(personas, "sky").map((item) => item.id)).toEqual([
      "marta-public",
      "kate-public",
      "sky",
    ]);

    const noPublic = personas.filter((item) => item.audience !== "public");
    expect(phoneLinePersonasForPicker(noPublic, "sky").map((item) => item.id)).toEqual([
      "sky",
      "marta",
    ]);
  });

  test("privatePersonasForPicker hides public personas except the selected one", () => {
    expect(privatePersonasForPicker(personas).map((item) => item.id)).toEqual(["sky", "marta"]);
    expect(privatePersonasForPicker(personas, "marta-public").map((item) => item.id)).toEqual([
      "marta-public",
      "sky",
      "marta",
    ]);

    const onlyPublic = personas.filter((item) => item.audience === "public");
    expect(privatePersonasForPicker(onlyPublic).map((item) => item.id)).toEqual([
      "marta-public",
      "kate-public",
    ]);
  });
});

describe("validateNewOwnerPhoneNumber", () => {
  test("accepts and trims strict E.164 numbers", () => {
    expect(validateNewOwnerPhoneNumber("  +15551234567  ", ["+34669910242"])).toEqual({
      ok: true,
      value: "+15551234567",
      next: ["+34669910242", "+15551234567"],
    });
  });

  test("rejects malformed, duplicate, and over-limit numbers", () => {
    const malformed = validateNewOwnerPhoneNumber("34669910242", []);
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.reason).toContain("E.164");

    const duplicate = validateNewOwnerPhoneNumber(" +34669910242 ", ["+34669910242"]);
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.reason).toContain("already in the owner numbers list");

    const eight = Array.from({ length: 8 }, (_, index) => `+155500000${index}`);
    const overLimit = validateNewOwnerPhoneNumber("+15559999999", eight);
    expect(overLimit.ok).toBe(false);
    if (!overLimit.ok) expect(overLimit.reason).toContain("At most 8 owner phone numbers");
  });
});

describe("phoneLineSettingsView", () => {
  test("shows the placeholder and clear action based on passphrase configuration", () => {
    expect(phoneLineSettingsView(baseSetting())).toEqual({
      setting: baseSetting(),
      busy: false,
      passphrasePlaceholder: "Set spoken passphrase",
      showClearPassphrase: false,
    });
    expect(phoneLineSettingsView(baseSetting({ hasOwnerPassphrase: true }), true)).toEqual({
      setting: baseSetting({ hasOwnerPassphrase: true }),
      busy: true,
      passphrasePlaceholder: "Configured (leave blank to keep)",
      showClearPassphrase: true,
    });
  });
});

describe("buildPhoneLineUpdatePayload", () => {
  test("omits ownerPassphrase when the input is blank", () => {
    const payload = buildPhoneLineUpdatePayload(3, baseDraft({ passphraseInput: "   " }));
    expect(payload).toEqual({
      expectedRevision: 3,
      inboundPersonaId: "marta-public",
      inboundVoice: null,
      outboundPersonaId: "marta-public",
      outboundVoice: null,
      martaSurname: "Serrano",
      kateSurname: "Vance",
      ownerPhoneNumbers: ["+34669910242"],
      ownerNumberTestBypass: false,
      paCalendarName: "PA Calendar",
      paCalendarId: null,
      answerRingDelay: 2,
      audioBackend: "auto",
    });
    expect("ownerPassphrase" in payload).toBe(false);

    const vocalisPayload = buildPhoneLineUpdatePayload(
      3,
      baseDraft({ audioBackend: "vocalis", passphraseInput: "" }),
    );
    expect(vocalisPayload.audioBackend).toBe("vocalis");
  });

  test("sends a trimmed passphrase string when entered", () => {
    const payload = buildPhoneLineUpdatePayload(
      4,
      baseDraft({ passphraseInput: "  saffron velvet  " }),
    );
    expect(payload.ownerPassphrase).toBe("saffron velvet");
    expect(payload.expectedRevision).toBe(4);
  });

  test("sends null when clearing the passphrase", () => {
    const payload = buildPhoneLineUpdatePayload(5, baseDraft({ passphraseInput: "replacement" }), {
      clearPassphrase: true,
    });
    expect(payload.ownerPassphrase).toBeNull();
  });

  test("rejects an invalid passphrase before sending", () => {
    expect(() => buildPhoneLineUpdatePayload(1, baseDraft({ passphraseInput: "!!!!" }))).toThrow();
  });
});

describe("phoneLineSettingsForm", () => {
  test("navigation and a late refresh preserve a draft and its revision until discard", async () => {
    let revision = 1;
    const renders: number[] = [];
    const form = phoneLineSettingsForm({
      get: async () => ({ available: true, body: baseSetting({ revision }) }),
      put: async () => {
        throw new Error("Unrequested phone line change");
      },
      render: ({ setting }) => renders.push(setting.revision),
      note() {},
      clearPassphraseInput() {},
    });
    await form.load();
    revision = 2;
    const late = form.load();
    expect(form.edit()).toBeTrue();
    expect(form.edit()).toBeFalse();
    await late;
    await form.load();
    expect(renders).toEqual([1]);
    expect(form.current()?.revision).toBe(1);
    form.discard();
    await form.load();
    expect(renders).toEqual([1, 1, 2]);
  });

  test("explains a refused draft in a sentence and sends nothing", async () => {
    const notes: Array<{ text: string; isError?: boolean }> = [];
    let puts = 0;
    const form = phoneLineSettingsForm({
      get: async () => ({ available: true, body: baseSetting() }),
      put: async () => {
        puts++;
        return { available: true, body: baseSetting() };
      },
      render: () => {},
      note: (text, isError) => notes.push({ text, isError }),
      clearPassphraseInput: () => {},
    });
    await form.load();
    await form.save(baseDraft({ kateSurname: " " }));
    expect(notes.at(-1)).toEqual({
      text: "Enter Kate's surname, up to 64 characters.",
      isError: true,
    });
    await form.save(baseDraft({ passphraseInput: "!!!!" }));
    expect(notes.at(-1)?.text).toStartWith("Use at least 4 letters or numbers");
    expect(puts).toBe(0);
  });

  test("loads, saves, keeps, clears, and reloads on revision conflict", async () => {
    const views: PhoneLineSettingsView[] = [];
    const notes: Array<{ text: string; isError?: boolean }> = [];
    const puts: PhoneLineSettingsUpdate[] = [];
    let clearCalls = 0;
    let getCalls = 0;
    let current: PhoneLineSettings = baseSetting();

    const form = phoneLineSettingsForm({
      get: async () => {
        getCalls += 1;
        return { available: true, body: current };
      },
      put: async (body) => {
        puts.push(body);
        if (body.expectedRevision !== current.revision) {
          return { available: false, reason: "Conflict", code: "revision_conflict" };
        }
        const hasOwnerPassphrase =
          body.ownerPassphrase === null
            ? false
            : typeof body.ownerPassphrase === "string"
              ? true
              : current.hasOwnerPassphrase;
        current = {
          revision: current.revision + 1,
          inboundPersonaId: body.inboundPersonaId,
          inboundVoice: body.inboundVoice,
          outboundPersonaId: body.outboundPersonaId,
          outboundVoice: body.outboundVoice,
          martaSurname: body.martaSurname,
          kateSurname: body.kateSurname,
          ownerPhoneNumbers: body.ownerPhoneNumbers,
          ownerNumberTestBypass: body.ownerNumberTestBypass,
          paCalendarName: body.paCalendarName,
          paCalendarId: body.paCalendarId,
          answerRingDelay: body.answerRingDelay,
          audioBackend: body.audioBackend ?? current.audioBackend,
          fullLineDeviceId:
            body.fullLineDeviceId !== undefined ? body.fullLineDeviceId : current.fullLineDeviceId,
          outboundCompanionDeviceId:
            body.outboundCompanionDeviceId !== undefined
              ? body.outboundCompanionDeviceId
              : current.outboundCompanionDeviceId,
          defaultOutboundDeviceRole:
            body.defaultOutboundDeviceRole ?? current.defaultOutboundDeviceRole,
          allowBluetoothListenIn:
            body.allowBluetoothListenIn !== undefined
              ? body.allowBluetoothListenIn
              : current.allowBluetoothListenIn,
          hasOwnerPassphrase,
        };
        return { available: true, body: current };
      },
      render: (view) => views.push(view),
      note: (text, isError) => notes.push({ text, isError }),
      clearPassphraseInput: () => {
        clearCalls += 1;
      },
    });

    await form.load();
    expect(getCalls).toBe(1);
    expect(clearCalls).toBe(1);
    expect(notes.at(-1)?.text).toBe("");
    expect(views.at(-1)).toMatchObject({
      busy: false,
      passphrasePlaceholder: "Set spoken passphrase",
      showClearPassphrase: false,
    });

    await form.save(
      baseDraft({
        martaSurname: "Navarro",
        ownerNumberTestBypass: true,
        passphraseInput: "saffron velvet",
      }),
    );
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({
      expectedRevision: 1,
      martaSurname: "Navarro",
      ownerNumberTestBypass: true,
      ownerPassphrase: "saffron velvet",
    });
    expect(form.current()).toMatchObject({ revision: 2, hasOwnerPassphrase: true });
    expect(notes.at(-1)?.text).toBe("Saved · Passphrase updated.");
    expect(views.at(-1)).toMatchObject({
      busy: false,
      passphrasePlaceholder: "Configured (leave blank to keep)",
      showClearPassphrase: true,
    });

    await form.save(baseDraft({ martaSurname: "Navarro", kateSurname: "Mercer" }));
    expect(puts).toHaveLength(2);
    expect("ownerPassphrase" in puts[1]!).toBe(false);
    expect(form.current()).toMatchObject({ revision: 3, hasOwnerPassphrase: true });
    expect(notes.at(-1)?.text).toBe("Saved.");

    await form.clearPassphrase(baseDraft({ martaSurname: "Navarro", kateSurname: "Mercer" }));
    expect(puts).toHaveLength(3);
    expect(puts[2]?.ownerPassphrase).toBeNull();
    expect(form.current()).toMatchObject({ revision: 4, hasOwnerPassphrase: false });
    expect(notes.at(-1)?.text).toBe("Passphrase cleared.");
    expect(views.at(-1)?.showClearPassphrase).toBe(false);

    // Simulate an external revision bump: the form reloads sanitized current state on 409.
    current = {
      ...current,
      revision: 5,
      martaSurname: "External",
      hasOwnerPassphrase: true,
    };
    await form.save(baseDraft({ martaSurname: "Stale attempt", passphraseInput: "new secret" }));
    expect(puts).toHaveLength(4);
    expect(puts[3]).toMatchObject({
      expectedRevision: 4,
      ownerPassphrase: "new secret",
    });
    expect(notes.at(-1)).toEqual({
      text: "Changed elsewhere; review the current Phone Line settings and try again.",
      isError: true,
    });
    expect(form.current()).toMatchObject({
      revision: 5,
      martaSurname: "External",
      hasOwnerPassphrase: true,
    });
    expect(views.at(-1)).toMatchObject({
      setting: { revision: 5, martaSurname: "External", hasOwnerPassphrase: true },
      busy: false,
    });
    expect(getCalls).toBe(2);
  });

  test("reports invalid draft values without calling put", async () => {
    const views: PhoneLineSettingsView[] = [];
    const notes: Array<{ text: string; isError?: boolean }> = [];
    let puts = 0;
    const form = phoneLineSettingsForm({
      get: async () => ({ available: true, body: baseSetting() }),
      put: async () => {
        puts += 1;
        return { available: true, body: baseSetting() };
      },
      render: (view) => views.push(view),
      note: (text, isError) => notes.push({ text, isError }),
      clearPassphraseInput: () => {},
    });

    await form.load();
    await form.save(baseDraft({ passphraseInput: "!!!!" }));
    expect(puts).toBe(0);
    expect(notes.at(-1)?.isError).toBe(true);
    expect((notes.at(-1)?.text ?? "").length).toBeGreaterThan(0);
    expect(views.at(-1)?.busy).toBe(false);
  });

  test("preserves unsaved draft edits via setBusy during in-flight and transiently failed saves", async () => {
    const views: PhoneLineSettingsView[] = [];
    const busyStates: boolean[] = [];
    const notes: Array<{ text: string; isError?: boolean }> = [];
    const form = phoneLineSettingsForm({
      get: async () => ({ available: true, body: baseSetting() }),
      put: async () => ({ available: false, reason: "Service busy", code: "unavailable" }),
      render: (view) => views.push(view),
      setBusy: (busy) => busyStates.push(busy),
      note: (text, isError) => notes.push({ text, isError }),
      clearPassphraseInput: () => {},
    });

    await form.load();
    expect(views).toHaveLength(1);
    await form.save(baseDraft({ martaSurname: "Unsaved Draft" }));
    // Only the initial load called render(); failed save toggled setBusy without overwriting form inputs.
    expect(views).toHaveLength(1);
    expect(busyStates).toEqual([true, false, false]);
    expect(notes.at(-1)).toEqual({ text: "Service busy", isError: true });
  });
});

describe("phone line desktop wiring", () => {
  test("renderer.html exposes the Phone Line settings section and controls", async () => {
    const html = await read("../renderer.html");

    expect(html).toContain('id="phone-line-settings-section"');
    expect(html).toContain('id="open-phone-line-settings"');
    expect(html).toContain("data-open-phone-line");
    expect(html).toContain("data-back-to-settings");
    expect(html).toContain('id="settings-phone-line-summary"');
    expect(html).toContain('id="settings-phone-line-error-banner"');
    expect(html).toContain('id="retry-phone-line-settings"');
    expect(html).toContain('id="settings-phone-device-conflict-note"');
    expect(html).toContain('id="phone-line-settings-title"');
    expect(html).toContain('aria-labelledby="phone-line-settings-title"');
    expect(html).toContain('id="phone-line-settings-form"');

    for (const id of [
      "settings-phone-inbound-persona",
      "settings-phone-inbound-voice-field",
      "settings-phone-inbound-voice",
      "settings-phone-outbound-persona",
      "settings-phone-outbound-voice-field",
      "settings-phone-outbound-voice",
      "settings-phone-marta-surname",
      "settings-phone-kate-surname",
      "settings-phone-owner-numbers",
      "settings-phone-owner-number-input",
      "settings-phone-owner-number-add",
      "settings-phone-passphrase",
      "settings-phone-passphrase-clear",
      "settings-phone-test-bypass",
      "settings-phone-test-bypass-note",
      "settings-phone-pa-calendar-name",
      "settings-phone-ring-delay",
      "settings-phone-audio-backend",
      "settings-phone-audio-backend-note",
      "settings-phone-line-note",
      "save-phone-line-settings",
    ]) {
      expect(html, id).toContain(`id="${id}"`);
    }

    const passphraseInput =
      html.match(/<input[^>]*id="settings-phone-passphrase"[^>]*>/s)?.[0] ?? "";
    expect(passphraseInput).toContain('type="password"');
    expect(passphraseInput).toContain('maxlength="128"');
    expect(passphraseInput).toContain('autocomplete="new-password"');
    expect(passphraseInput).toContain('placeholder="Set spoken passphrase"');

    const clearButton =
      html.match(/<button[^>]*id="settings-phone-passphrase-clear"[^>]*>/s)?.[0] ?? "";
    expect(clearButton).toMatch(/\bhidden\b/);
    expect(html).toContain('id="settings-phone-line-note"');
    expect(html).toMatch(/id="settings-phone-line-note"[^>]*role="status"/s);
    expect(html).toMatch(/id="settings-phone-line-note"[^>]*aria-live="polite"/s);

    const ringDelay = html.match(/<input[^>]*id="settings-phone-ring-delay"[^>]*>/s)?.[0] ?? "";
    expect(ringDelay).toContain('type="number"');
    expect(ringDelay).toContain('min="0"');
    expect(ringDelay).toContain('max="10"');
    expect(ringDelay).toContain('step="1"');
  });

  test("resolvePhoneLinePickerSelection preserves unsaved persona and voice drafts across catalog reloads", () => {
    // Unsaved persona switch from marta-public -> kate-public must not revert to marta-public.
    expect(
      resolvePhoneLinePickerSelection("kate-public", "", true, "marta-public", "voice_default"),
    ).toEqual({
      personaId: "kate-public",
      voice: null,
    });

    // Unsaved voice change on marta-public must not revert to the server snapshot's voice.
    expect(
      resolvePhoneLinePickerSelection(
        "marta-public",
        "voice_alt",
        false,
        "marta-public",
        "voice_default",
      ),
    ).toEqual({
      personaId: "marta-public",
      voice: "voice_alt",
    });

    // When capabilities arrive after Phone Line loaded (voice picker was still hidden), adopt saved voice.
    expect(
      resolvePhoneLinePickerSelection("marta-public", "", true, "marta-public", "voice_alt"),
    ).toEqual({
      personaId: "marta-public",
      voice: "voice_alt",
    });

    // Uninitialized select falls back to the loaded snapshot.
    expect(resolvePhoneLinePickerSelection("", "", true, "marta-public", "voice_alt")).toEqual({
      personaId: "marta-public",
      voice: "voice_alt",
    });
  });

  test("desktop-app.ts wires the form, pickers, number validation, clear, and refresh", async () => {
    const source = await read("./desktop-app.ts");
    expect(source).toContain("phoneLineSettingsForm");
    expect(source).toContain("phoneLinePersonasForPicker");
    expect(source).toContain("privatePersonasForPicker");
    expect(source).toContain("resolvePhoneLinePickerSelection");
    expect(source).toContain("validateNewOwnerPhoneNumber");
    expect(source).toContain("window.overseer.settings.phoneLine()");
    expect(source).toContain("window.overseer.settings.updatePhoneLine(body)");
    expect(source).toContain("phoneLineSettings.save(readPhoneLineDraft())");
    expect(source).toContain("phoneLineSettings.clearPassphrase(readPhoneLineDraft())");
    expect(source).toContain("refreshPhoneLineSettings");
    expect(source).toContain("void refreshPhoneLineSettings();");
    expect(source).toContain("phone-line-settings-section");
    expect(source).toContain("phoneLineSection.hidden = false");
    expect(source).toContain("if (!phoneLineSettings.current()) setPhoneLineBusy(true);");
    expect(source).toContain("phonePassphraseInput.placeholder = view.passphrasePlaceholder");
    expect(source).toContain("phonePassphraseClearButton.hidden = !view.showClearPassphrase");
    const shell = await read("./desktop-shell.tsx");
    expect(shell).toContain("if (!(target instanceof Element)) return;");
    expect(shell).toContain('target.closest("[data-back-to-settings]")');
    expect(shell).toContain('target.closest("[data-open-phone-line]")');
  });

  test("main-runtime handles both phone line channels only from the desktop page", async () => {
    const main = await read("./main-runtime.ts");
    for (const channel of ["settings-phone-line-get", "settings-phone-line-put"]) {
      const at = main.indexOf(`ipc.handle("${channel}"`);
      expect(at, channel).toBeGreaterThan(-1);
      expect(main.slice(at, at + 600), channel).toContain("fromDesktopPage(event)");
    }
    expect(main).toContain('"/v1/settings/phone-line"');
    expect(main).toContain("Phone line settings are only available from the desktop window.");
  });

  test("preload exposes phoneLine and updatePhoneLine", async () => {
    const preload = await read("./preload.ts");
    expect(preload).toContain('phoneLine: () => ipcRenderer.invoke("settings-phone-line-get")');
    expect(preload).toContain(
      'updatePhoneLine: (body: unknown) => ipcRenderer.invoke("settings-phone-line-put", body)',
    );
  });

  test("Phone Line styles use theme variables, focus rings, high contrast, and forced colors", async () => {
    const css = await read("./ambient-app.css");
    expect(css).toContain(".phone-line-section");
    expect(css).toContain(".phone-line-surnames");
    expect(css).toContain(".phone-number-list");
    expect(css).toContain(".phone-number-item");
    expect(css).toContain(".phone-passphrase-row");
    expect(css).toContain(".phone-line-toggle");
    expect(css).toContain(".phone-line-section .button:focus-visible");
    expect(css).toContain(".phone-line-section input:focus-visible");
    for (const token of [
      "var(--t3-border)",
      "var(--t3-foreground)",
      "var(--t3-foreground-secondary)",
      "var(--t3-grouped-card)",
      "var(--t3-card)",
      "var(--t3-primary)",
      "var(--t3-focus)",
      "var(--t3-danger-foreground)",
    ]) {
      expect(css, token).toContain(token);
    }
    expect(css).toMatch(/@media \(prefers-contrast: more\)[\s\S]*\.phone-line-section/);
    const forcedIndex = css.lastIndexOf("@media (forced-colors: active)");
    expect(forcedIndex).toBeGreaterThan(-1);
    const forcedBlock = css.slice(forcedIndex);
    expect(forcedBlock).toContain(".phone-line-section");
    expect(forcedBlock).toContain(".phone-line-toggle");
    expect(forcedBlock).toContain(".phone-number-item");
  });
});
