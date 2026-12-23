import { describe, expect, test } from "bun:test";
import {
  androidPhoneLinePersonasForPicker,
  androidPrivatePersonasForPicker,
  buildAndroidPhoneLineUpdate,
  describeAndroidNativeAudioStatus,
  describeAndroidPhoneLineDeviceMode,
  isPhoneLineConflictError,
  phoneLinePassphrasePlaceholder,
  validateAndroidOwnerPhoneNumber,
  type AndroidPhoneLineDraft,
  type AndroidPhoneLinePersonaOption,
} from "./phone-line-settings.ts";

const read = (path: string) => Bun.file(new URL(path, import.meta.url)).text();

const personas: AndroidPhoneLinePersonaOption[] = [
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

const baseDraft = (overrides: Partial<AndroidPhoneLineDraft> = {}): AndroidPhoneLineDraft => ({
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

describe("androidPhoneLinePersonasForPicker", () => {
  test("prefers public personas and keeps a selected non-public one", () => {
    expect(androidPhoneLinePersonasForPicker(personas).map((item) => item.id)).toEqual([
      "marta-public",
      "kate-public",
    ]);
    expect(androidPhoneLinePersonasForPicker(personas, "sky").map((item) => item.id)).toEqual([
      "marta-public",
      "kate-public",
      "sky",
    ]);
    const noPublic = personas.filter((item) => item.audience !== "public");
    expect(androidPhoneLinePersonasForPicker(noPublic, "marta").map((item) => item.id)).toEqual([
      "sky",
      "marta",
    ]);
  });
});

describe("androidPrivatePersonasForPicker", () => {
  test("hides public personas except the selected one and falls back when none are private", () => {
    expect(androidPrivatePersonasForPicker(personas).map((item) => item.id)).toEqual([
      "sky",
      "marta",
    ]);
    expect(androidPrivatePersonasForPicker(personas, "kate-public").map((item) => item.id)).toEqual(
      ["kate-public", "sky", "marta"],
    );
    const onlyPublic = personas.filter((item) => item.audience === "public");
    expect(androidPrivatePersonasForPicker(onlyPublic).map((item) => item.id)).toEqual([
      "marta-public",
      "kate-public",
    ]);
  });
});

describe("validateAndroidOwnerPhoneNumber", () => {
  test("accepts and trims strict E.164 numbers", () => {
    expect(validateAndroidOwnerPhoneNumber(" +15551234567 ", ["+34669910242"])).toEqual({
      ok: true,
      value: "+15551234567",
      next: ["+34669910242", "+15551234567"],
    });
  });

  test("rejects malformed, duplicate, and over-limit numbers", () => {
    for (const bad of ["34669910242", "+01234567", "+123", "+34 669 910 242"]) {
      const result = validateAndroidOwnerPhoneNumber(bad, []);
      expect(result.ok, bad).toBe(false);
      if (!result.ok) expect(result.reason).toContain("E.164");
    }

    const duplicate = validateAndroidOwnerPhoneNumber("+34669910242", ["+34669910242"]);
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.reason).toContain("already in the owner numbers list");

    const eight = Array.from({ length: 8 }, (_, index) => `+155500000${index}`);
    const overLimit = validateAndroidOwnerPhoneNumber("+15559999999", eight);
    expect(overLimit.ok).toBe(false);
    if (!overLimit.ok) expect(overLimit.reason).toContain("At most 8 owner phone numbers");
  });
});

describe("buildAndroidPhoneLineUpdate", () => {
  test("omits ownerPassphrase when blank, sends a trimmed string, and sends null on clear", () => {
    const omitted = buildAndroidPhoneLineUpdate(2, baseDraft({ passphraseInput: "   " }));
    expect(omitted).toEqual({
      expectedRevision: 2,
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
    expect("ownerPassphrase" in omitted).toBe(false);

    const nativeUpdate = buildAndroidPhoneLineUpdate(
      2,
      baseDraft({ audioBackend: "native", passphraseInput: "" }),
    );
    expect(nativeUpdate.audioBackend).toBe("native");

    const entered = buildAndroidPhoneLineUpdate(
      3,
      baseDraft({ passphraseInput: "  saffron velvet  " }),
    );
    expect(entered.ownerPassphrase).toBe("saffron velvet");

    const cleared = buildAndroidPhoneLineUpdate(4, baseDraft({ passphraseInput: "replacement" }), {
      clearPassphrase: true,
    });
    expect(cleared.ownerPassphrase).toBeNull();
  });

  test("rejects invalid values before sending", () => {
    expect(() => buildAndroidPhoneLineUpdate(1, baseDraft({ passphraseInput: "!!!!" }))).toThrow();
    expect(() =>
      buildAndroidPhoneLineUpdate(1, baseDraft({ ownerPhoneNumbers: ["34669910242"] })),
    ).toThrow();
    expect(() => buildAndroidPhoneLineUpdate(1, baseDraft({ answerRingDelay: 11 }))).toThrow();
  });
});

describe("phoneLinePassphrasePlaceholder", () => {
  test("matches the configured state", () => {
    expect(phoneLinePassphrasePlaceholder(false)).toBe("Set spoken passphrase");
    expect(phoneLinePassphrasePlaceholder(true)).toBe("Configured (leave blank to keep)");
  });

  test("recognizes Android and iOS native HTTP 409 conflict rejections", () => {
    expect(
      isPhoneLineConflictError(Object.assign(new Error("Request failed"), { code: "HTTP_409" })),
    ).toBe(true);
    expect(isPhoneLineConflictError(new Error("Overseer returned HTTP 409"))).toBe(true);
    expect(
      isPhoneLineConflictError(Object.assign(new Error("Conflict"), { code: "revision_conflict" })),
    ).toBe(true);
    expect(isPhoneLineConflictError(new Error("Network offline"))).toBe(false);
  });
});

describe("describeAndroidNativeAudioStatus", () => {
  test("describes priv_app, shizuku, permission-required, and SkyPhone via Vocalis fallback", () => {
    expect(
      describeAndroidNativeAudioStatus({
        mode: "priv_app",
        available: true,
        active: false,
        reason: null,
        txStrategy: null,
        shizukuRunning: false,
        shizukuPermissionGranted: false,
        hasTelephonyDevices: true,
        audioBackend: "auto",
      }),
    ).toMatchObject({
      title: "Native Audio Ready (Root / priv-app)",
      tone: "ready",
      showGrantShizuku: false,
    });

    expect(
      describeAndroidNativeAudioStatus({
        mode: "shizuku",
        available: true,
        active: false,
        reason: null,
        txStrategy: null,
        shizukuRunning: true,
        shizukuPermissionGranted: true,
        hasTelephonyDevices: true,
        audioBackend: "auto",
      }),
    ).toMatchObject({
      title: "Native Audio Ready (Shizuku)",
      tone: "ready",
      showGrantShizuku: false,
    });

    expect(
      describeAndroidNativeAudioStatus({
        mode: "unavailable",
        available: false,
        active: false,
        reason: "shizuku_permission_required",
        txStrategy: null,
        shizukuRunning: true,
        shizukuPermissionGranted: false,
        hasTelephonyDevices: true,
        audioBackend: "auto",
      }),
    ).toMatchObject({
      title: "Shizuku Permission Required",
      tone: "action",
      showGrantShizuku: true,
    });

    const fallback = describeAndroidNativeAudioStatus({
      mode: "unavailable",
      available: false,
      active: false,
      reason: "shizuku_not_running",
      txStrategy: null,
      shizukuRunning: false,
      shizukuPermissionGranted: false,
      hasTelephonyDevices: true,
      audioBackend: "auto",
    });
    expect(fallback.title).toContain("SkyPhone via Vocalis");
    expect(fallback.tone).toBe("fallback");
    expect(fallback.showGrantShizuku).toBe(false);
  });

  test("describes full_line, outbound_companion, and disabled device modes", () => {
    const baseSettings = { fullLineDeviceId: "redmi-1", outboundCompanionDeviceId: "s26-1" };
    expect(
      describeAndroidPhoneLineDeviceMode({
        companionStatus: null,
        currentDeviceId: "redmi-1",
        settings: baseSettings,
      }),
    ).toMatchObject({ role: "full_line", title: "Full Line (ROLE_DIALER)" });

    expect(
      describeAndroidPhoneLineDeviceMode({
        companionStatus: {
          companionModeEnabled: true,
          deviceRole: "outbound_companion",
          allowBluetoothListenIn: false,
          activeCompanionCall: false,
          activeCompanionCallId: null,
        },
        currentDeviceId: "s26-1",
        settings: baseSettings,
      }),
    ).toMatchObject({
      role: "outbound_companion",
      title: "Outbound-Only Companion (Shizuku / Root)",
      companionEnabled: true,
    });

    expect(
      describeAndroidPhoneLineDeviceMode({
        companionStatus: {
          companionModeEnabled: false,
          deviceRole: "disabled",
          allowBluetoothListenIn: false,
          activeCompanionCall: false,
          activeCompanionCallId: null,
        },
        currentDeviceId: "s26-1",
        settings: baseSettings,
      }),
    ).toMatchObject({
      role: "outbound_companion",
      companionEnabled: false,
    });

    expect(
      describeAndroidPhoneLineDeviceMode({
        companionStatus: null,
        currentDeviceId: "other-device",
        settings: baseSettings,
      }),
    ).toMatchObject({ role: "disabled" });
  });
});

describe("phone line Android and iOS wiring", () => {
  test("index.html includes phone line settings containers", async () => {
    const html = await read("../index.html");
    expect(html).toContain('id="phone-line-settings"');
    expect(html).toContain('id="phone-line-settings-result"');
  });

  test("main.ts renders the Phone Line settings through the native bridge", async () => {
    const source = await read("./main.ts");
    expect(source).toContain("./phone-line-settings.ts");
    expect(source).toContain("androidPrivatePersonasForPicker");
    expect(source).toContain("renderAndroidPhoneLineSettings");
    expect(source).toContain("getPhoneLineSettings(): Promise<PhoneLineSettings>");
    expect(source).toContain(
      "putPhoneLineSettings(options: PhoneLineSettingsUpdate): Promise<PhoneLineSettings>",
    );
    expect(source).toContain("Native.getPhoneLineSettings()");
    expect(source).toContain("Native.putPhoneLineSettings(body)");
    expect(source).toContain('const phoneLineRoot = $("#phone-line-settings")');
    expect(source).toContain('const phoneLineResult = $("#phone-line-settings-result")');
    expect(source).toContain("renderAndroidPhoneLineSettings({");
    expect(source).toContain("personas: capabilities.personas");
    expect(source).toContain("personas: androidPrivatePersonasForPicker");
  });

  test("SecureCredentialPlugin.java exposes GET and PUT phone line routes", async () => {
    const source = await read(
      "../android/app/src/main/java/com/heliasar/overseer/SecureCredentialPlugin.java",
    );
    expect(source).toContain("public void getPhoneLineSettings(PluginCall call)");
    expect(source).toContain('runHttp(call, "/v1/settings/phone-line", "GET", null)');
    expect(source).toContain("public void putPhoneLineSettings(PluginCall call)");
    expect(source).toContain('call.getInt("expectedRevision")');
    expect(source).toContain('call.reject("expectedRevision is required", "INVALID_ARGUMENT")');
    expect(source).toContain('runHttp(call, "/v1/settings/phone-line", "PUT", body)');
  });

  test("DeviceAPI.swift maps both phone line methods to the daemon route", async () => {
    const source = await read("../ios/App/App/DeviceAPI.swift");
    expect(source).toContain('case "getPhoneLineSettings", "putPhoneLineSettings":');
    expect(source).toContain('path = "/v1/settings/phone-line"');
    expect(source).toContain('if call.methodName == "putPhoneLineSettings" { method = "PUT" }');
  });

  test("OverseerViewController.swift bridges both phone line methods", async () => {
    const source = await read("../ios/App/App/OverseerViewController.swift");
    expect(source).toContain('"getPhoneLineSettings", "putPhoneLineSettings"');
    expect(source).toContain(
      "@objc func getPhoneLineSettings(_ call: CAPPluginCall) { execute(call) }",
    );
    expect(source).toContain(
      "@objc func putPhoneLineSettings(_ call: CAPPluginCall) { execute(call) }",
    );
  });

  test("style.css styles the phone line card with theme variables", async () => {
    const css = await read("./style.css");
    expect(css).toContain(".phone-line-card");
    expect(css).toContain(".phone-line-field-group");
    expect(css).toContain(".phone-line-field-label");
    expect(css).toContain(".phone-number-list");
    expect(css).toContain(".phone-number-item");
    expect(css).toContain(".phone-number-item--empty");
    expect(css).toContain(".phone-number-add");
    expect(css).toContain(".phone-passphrase-row");
    expect(css).toContain(".phone-line-toggle");
    expect(css).toContain("#phone-line-settings-result");
    expect(css).toContain('#phone-line-settings-result[data-error="true"]');
    expect(css).toContain("color-mix");
    for (const token of [
      "var(--t3-border)",
      "var(--t3-foreground)",
      "var(--t3-foreground-secondary)",
      "var(--t3-grouped-card",
      "var(--t3-card)",
      "var(--t3-primary)",
      "var(--t3-danger-foreground)",
    ]) {
      expect(css, token).toContain(token);
    }
  });
});
