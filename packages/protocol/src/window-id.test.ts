import { describe, expect, test } from "bun:test";
import {
  linuxDesktopAppIdCandidates,
  matchesDesktopBundle,
  normalizeDesktopAppId,
  resolveLinuxDesktopAppId,
  stableDesktopWindowId,
} from "./window-id.ts";

describe("stableDesktopWindowId", () => {
  test("preserves decimal uint32 strings and trims surrounding whitespace", () => {
    expect(stableDesktopWindowId("1")).toBe(1);
    expect(stableDesktopWindowId(" 42 ")).toBe(42);
    expect(stableDesktopWindowId("4294967295")).toBe(0xffffffff);
  });

  test("preserves positive X11 hex IDs", () => {
    expect(stableDesktopWindowId("0x1")).toBe(1);
    expect(stableDesktopWindowId("0x04000012")).toBe(0x04000012);
    expect(stableDesktopWindowId("0xFFFFFFFF")).toBe(0xffffffff);
  });

  test("rejects out-of-range uint32 values and empty/whitespace-only IDs", () => {
    expect(stableDesktopWindowId("0")).toBeUndefined();
    expect(stableDesktopWindowId("000")).toBeUndefined();
    expect(stableDesktopWindowId("4294967296")).toBeUndefined();
    expect(stableDesktopWindowId("0x00000000")).toBeUndefined();
    expect(stableDesktopWindowId("0x0")).toBeUndefined();
    expect(stableDesktopWindowId("")).toBeUndefined();
    expect(stableDesktopWindowId("   \t\n")).toBeUndefined();
  });

  test("deterministically hashes opaque Wayland IDs into positive uint32 values", () => {
    const raw = "kwin:{11111111-2222-3333-4444-555555555555}";
    const first = stableDesktopWindowId(raw);
    const second = stableDesktopWindowId(raw);
    expect(first).toBe(second);
    expect(first).toBeDefined();
    expect(first!).toBeGreaterThanOrEqual(1);
    expect(first!).toBeLessThanOrEqual(0xffffffff);
    expect(Number.isInteger(first!)).toBe(true);
  });

  test("distinguishes distinct UUIDs and rejects control characters", () => {
    const a = stableDesktopWindowId("kwin:{11111111-2222-3333-4444-555555555555}");
    const b = stableDesktopWindowId("kwin:{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}");
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a).not.toBe(b);

    expect(stableDesktopWindowId("\u0000")).toBeUndefined();
    expect(stableDesktopWindowId("kwin:bad\u0007id")).toBeUndefined();
  });
});

describe("normalizeDesktopAppId", () => {
  test("strips trailing .desktop suffixes", () => {
    expect(normalizeDesktopAppId("org.kde.konsole.desktop")).toBe("org.kde.konsole");
    expect(normalizeDesktopAppId("firefox.desktop")).toBe("firefox");
    expect(normalizeDesktopAppId("org.kde.konsole.DESKTOP")).toBe("org.kde.konsole");
  });

  test("preserves reverse-DNS app IDs and trims whitespace", () => {
    expect(normalizeDesktopAppId("com.heliasar.overseer")).toBe("com.heliasar.overseer");
    expect(normalizeDesktopAppId("org.kde.konsole")).toBe("org.kde.konsole");
    expect(normalizeDesktopAppId("  org.kde.konsole  ")).toBe("org.kde.konsole");
  });

  test("replaces invalid characters and normalizes separators", () => {
    expect(normalizeDesktopAppId("My App")).toBe("My.App");
    expect(normalizeDesktopAppId("foo/bar:baz")).toBe("foo.bar.baz");
    expect(normalizeDesktopAppId("  ...hidden... ")).toBe("hidden");
    expect(normalizeDesktopAppId("a..b")).toBe("a.b");
    expect(normalizeDesktopAppId("foo bar.desktop")).toBe("foo.bar");
  });

  test("returns undefined for empty, missing, or unusable inputs", () => {
    expect(normalizeDesktopAppId(undefined)).toBeUndefined();
    expect(normalizeDesktopAppId(null)).toBeUndefined();
    expect(normalizeDesktopAppId("")).toBeUndefined();
    expect(normalizeDesktopAppId("   ")).toBeUndefined();
    expect(normalizeDesktopAppId(".desktop")).toBeUndefined();
    expect(normalizeDesktopAppId("///")).toBeUndefined();
    expect(normalizeDesktopAppId("!!!")).toBeUndefined();
  });
});

describe("resolveLinuxDesktopAppId", () => {
  test("prefers wm_class when compositor synthesizes app_id equal to window_id", () => {
    const windowId = "kwin:{192b2868-e4ae-4c4c-bb3f-943dcdfbf2ba}";
    expect(resolveLinuxDesktopAppId(windowId, "plasmashell", windowId)).toBe("plasmashell");
    expect(resolveLinuxDesktopAppId(windowId, "1password", windowId)).toBe("1password");
    expect(resolveLinuxDesktopAppId(windowId, undefined, windowId)).toBe(
      "kwin.192b2868-e4ae-4c4c-bb3f-943dcdfbf2ba",
    );
  });

  test("prefers real desktop app_id over wm_class", () => {
    expect(
      resolveLinuxDesktopAppId(
        "org.kde.konsole.desktop",
        "konsole",
        "kwin:{11111111-2222-3333-4444-555555555555}",
      ),
    ).toBe("org.kde.konsole");
  });

  test("prefers wm_class over generic toolkit/runtime app_ids like electron", () => {
    expect(resolveLinuxDesktopAppId("electron", "Bitwarden", "0x1")).toBe("Bitwarden");
    expect(resolveLinuxDesktopAppId("electron35", "1Password", "0x2")).toBe("1Password");
    expect(resolveLinuxDesktopAppId("python3", "KeePassXC", "0x3")).toBe("KeePassXC");
    expect(resolveLinuxDesktopAppId("electron", undefined, "0x4")).toBe("electron");
  });

  test("linuxDesktopAppIdCandidates returns all distinct normalized identities", () => {
    expect(linuxDesktopAppIdCandidates("electron", "Bitwarden", "0x1")).toEqual([
      "Bitwarden",
      "electron",
    ]);
    expect(linuxDesktopAppIdCandidates("com.custom.wrapper", "1Password", "0x2")).toEqual([
      "com.custom.wrapper",
      "1Password",
    ]);
    expect(linuxDesktopAppIdCandidates("kwin:{abc}", "plasmashell", "kwin:{abc}")).toEqual([
      "plasmashell",
    ]);
  });

  test("matchesDesktopBundle covers dotted, underscore, hyphenated, digit-versioned, and sandboxed Linux prefixes", () => {
    const secrets = new Set([
      "1password",
      "bitwarden",
      "com.onepassword.onepassword",
      "org.kde.kwalletmanager",
      "kwalletmanager",
      "kwalletd",
      "pinentry",
      "org.gnupg.pinentry",
      "polkit-kde-authentication-agent",
    ]);
    for (const id of [
      "1password",
      "1password-beta",
      "1password_1password",
      "snap.1password.1password",
      "snap.bitwarden",
      "snap.bitwarden.bitwarden",
      "flatpak.com.onepassword.OnePassword",
      "appimagekit_8f9a1b2c-bitwarden",
      "appimagekit_Bitwarden",
      "org.kde.kwalletmanager5",
      "kwalletmanager5",
      "kwalletd5",
      "kwalletd6",
      "pinentry-qt5",
      "pinentry-gnome3",
      "org.gnupg.pinentry-qt",
      "org.gnupg.pinentry-qt5",
      "polkit-kde-authentication-agent-1",
    ]) {
      expect(matchesDesktopBundle(id, secrets)).toBe(true);
    }
    expect(matchesDesktopBundle("org.kde.kate", secrets)).toBe(false);
    expect(matchesDesktopBundle("bitwardenly", secrets)).toBe(false);

    const browsers = new Set(["google-chrome", "microsoft-edge", "firefox", "brave"]);
    for (const id of [
      "google-chrome-stable",
      "microsoft-edge-stable",
      "microsoft-edge-beta",
      "firefox_firefox",
      "snap.firefox.firefox",
      "snap.brave.brave",
    ]) {
      expect(matchesDesktopBundle(id, browsers)).toBe(true);
    }
    expect(matchesDesktopBundle("google-cloud-cli", browsers)).toBe(false);
  });
});
