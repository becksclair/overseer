import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { windowLookupSchema } from "@overseer/protocol";

export interface MacSnapshotWindow {
  id: number;
  title: string;
  bundleId?: string;
  ownerName: string;
  pid: number;
  bounds: { x: number; y: number; width: number; height: number };
}

export interface MacSnapshotPointer {
  x: number;
  y: number;
  insideWindow: boolean;
}

export type MacSnapshotCaptureResult =
  | {
      status: "captured";
      window: MacSnapshotWindow;
      imageWidth: number;
      imageHeight: number;
      png: Buffer;
      axText?: string;
      axTruncated?: boolean;
      pointer?: MacSnapshotPointer;
      capturedAt: string;
    }
  | {
      status: "unavailable";
      reason: string;
      message: string;
    };

export interface MacSnapshotPolicy {
  deniedBundles?: readonly string[];
  deniedTitles?: readonly string[];
  deniedDomains?: readonly string[];
}

export interface MacSnapshotEligibilityInput {
  bundleId?: string;
  ownerName: string;
  title: string;
  allowMessaging: boolean;
  preCaptureOriginHost?: string | null;
  postCaptureOriginHost?: string | null;
  policy?: MacSnapshotPolicy;
}

export const DEFAULT_DENIED_BUNDLES = new Set([
  "com.1password.1password",
  "com.onepassword",
  "com.onepassword.onepassword",
  "com.agilebits.onepassword7",
  "com.agilebits.onepassword-osx",
  "com.apple.keychainaccess",
  "com.bitwarden",
  "com.bitwarden.desktop",
  "com.apple.securityagent",
  "com.apple.usernotificationcenter",
  "1password",
  "1password-beta",
  "onepassword",
  "bitwarden",
  "org.keepassxc.keepassxc",
  "keepassxc",
  "org.kde.kwalletmanager",
  "kwalletmanager",
  "org.gnome.seahorse.application",
  "org.gnome.seahorse",
  "seahorse",
  "org.gnome.world.secrets",
  "me.proton.pass",
  "proton-pass",
]);

export const MESSAGING_BUNDLES = new Set([
  "com.apple.mobilesms",
  "org.whispersystems.signal-desktop",
  "signal",
  "signal-desktop",
  "org.signal.signal",
]);

export const BROWSER_BUNDLES = new Set([
  "com.brave.browser",
  "com.brave.browser.beta",
  "com.brave.browser.nightly",
  "com.google.chrome",
  "com.google.chrome.beta",
  "com.google.chrome.dev",
  "com.google.chrome.canary",
  "com.apple.safari",
  "com.apple.safaritechnologypreview",
  "company.thebrowser.browser",
  "org.mozilla.firefox",
  "org.mozilla.firefoxdeveloperedition",
  "org.mozilla.nightly",
  "com.microsoft.edgemac",
  "com.microsoft.edge",
  "com.vivaldi.vivaldi",
  "brave-browser",
  "brave-browser-beta",
  "brave-browser-nightly",
  "brave_brave",
  "google-chrome",
  "google-chrome-beta",
  "google-chrome-unstable",
  "chromium",
  "chromium-browser",
  "org.chromium.chromium",
  "firefox",
  "firefox-esr",
  "firefox-developer-edition",
  "firefox-nightly",
  "vivaldi",
  "vivaldi-stable",
  "opera",
  "librewolf",
  "io.gitlab.librewolf-community",
  "org.gnome.epiphany",
  "epiphany",
  "microsoft-edge",
  "zen",
  "zen-browser",
  "app.zen_browser.zen",
]);

export const OWN_APP_BUNDLES = new Set(["com.heliasar.overseer", "overseer-desktop", "overseer"]);

export const SYSTEM_CHROME_BUNDLES = new Set([
  "com.apple.dock",
  "com.apple.windowmanager",
  "com.apple.systemuiserver",
  "com.apple.controlcenter",
  "com.apple.notificationcenterui",
  "com.apple.loginwindow",
  "com.apple.spotlight",
  "com.apple.screencaptureui",
  "org.kde.plasmashell",
  "plasmashell",
  "kwin",
  "kwin_wayland",
  "org.kde.krunner",
  "krunner",
  "xdg-desktop-portal",
  "xdg-desktop-portal-kde",
  "xdg-desktop-portal-gtk",
  "xdg-desktop-portal-gnome",
  "waybar",
  "mako",
  "swaybg",
  "gnome-shell",
]);

export const SYSTEM_CHROME_OWNERS = new Set([
  "Dock",
  "Window Server",
  "SystemUIServer",
  "Control Center",
  "Wallpaper",
  "plasmashell",
  "kwin_wayland",
  "krunner",
  "waybar",
  "mako",
  "xembedsniproxy",
  "kaccess",
]);

export const MAX_LISTED_WINDOWS = 64;

export interface MacEligibleWindow {
  pid: number;
  id: number;
  bundleId: string;
  ownerName: string;
  title: string;
}

export type MacWindowListResult =
  | { status: "ok"; windows: MacEligibleWindow[] }
  | { status: "unavailable"; reason: string; message: string };

export interface MacWindowListEligibilityInput {
  pid: number;
  id: number;
  bundleId?: string | null;
  ownerName?: string | null;
  title?: string | null;
}

export interface MacWindowListEligibilityOptions {
  excludePid?: number;
  policy?: MacSnapshotPolicy;
}

export function matchesBundleOrSubBundle(
  bundleLower: string,
  excluded: ReadonlySet<string>,
): boolean {
  for (const prefix of excluded) {
    if (
      bundleLower === prefix ||
      bundleLower.startsWith(`${prefix}.`) ||
      bundleLower.startsWith(`${prefix}_`)
    ) {
      return true;
    }
  }
  return false;
}

function cleanMetadataText(raw: string, maxLength: number): string {
  return raw
    .replace(/[\p{Cc}\r\n]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

/**
 * Pure policy evaluation mirroring `SnapShot.swift list-windows`:
 * CG metadata only (no AX reads, no screen capture, no activation). Excludes our own app by PID
 * and bundle ID, fails closed on missing/invalid identity, enforces sensitive/configured bundles,
 * requires a verifiable CG title when a title denylist is configured, and declines browser windows
 * fail-closed whenever a domain denylist is configured.
 */
export function evaluateWindowListEligibility(
  input: MacWindowListEligibilityInput,
  options: MacWindowListEligibilityOptions = {},
): { allowed: true } | { allowed: false; reason: string; message: string } {
  const bundleId = typeof input.bundleId === "string" ? input.bundleId.trim() : "";
  const identityCheck = windowLookupSchema.safeParse({
    pid: input.pid,
    windowId: input.id,
    bundleId,
  });
  const ownerName = typeof input.ownerName === "string" ? input.ownerName.trim() : "";
  if (!identityCheck.success || !ownerName) {
    return {
      allowed: false,
      reason: "missing_identity",
      message: "Window is missing verified process, window, or bundle identity.",
    };
  }
  if (options.excludePid !== undefined && input.pid === options.excludePid) {
    return { allowed: false, reason: "own_app", message: "Overseer windows cannot be observed." };
  }
  const bundleLower = bundleId.toLowerCase();
  if (matchesBundleOrSubBundle(bundleLower, OWN_APP_BUNDLES)) {
    return { allowed: false, reason: "own_app", message: "Overseer windows cannot be observed." };
  }
  if (SYSTEM_CHROME_OWNERS.has(ownerName) || SYSTEM_CHROME_BUNDLES.has(bundleLower)) {
    return {
      allowed: false,
      reason: "system_chrome",
      message: "System chrome windows cannot be observed.",
    };
  }
  const extraDenied = new Set(
    (options.policy?.deniedBundles ?? []).map((b) => b.trim().toLowerCase()).filter(Boolean),
  );
  if (
    matchesBundleOrSubBundle(bundleLower, DEFAULT_DENIED_BUNDLES) ||
    matchesBundleOrSubBundle(bundleLower, extraDenied)
  ) {
    return {
      allowed: false,
      reason: "denied_app",
      message: `Observation is blocked for ${ownerName}.`,
    };
  }
  if (matchesBundleOrSubBundle(bundleLower, MESSAGING_BUNDLES)) {
    return {
      allowed: false,
      reason: "denied_messaging",
      message: `Observation is blocked for messaging app ${ownerName}.`,
    };
  }
  const deniedDomains = (options.policy?.deniedDomains ?? [])
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  if (deniedDomains.length > 0 && matchesBundleOrSubBundle(bundleLower, BROWSER_BUNDLES)) {
    return {
      allowed: false,
      reason: "denied_domain",
      message:
        "Browser windows are declined fail-closed while a domain denylist is active (no AX reads).",
    };
  }
  const deniedTitles = (options.policy?.deniedTitles ?? [])
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (deniedTitles.length > 0) {
    const titleLower = (input.title ?? "").trim().toLowerCase();
    if (!titleLower) {
      return {
        allowed: false,
        reason: "unverified_window_title",
        message: "Could not verify CG window title against your denylist; declined fail-closed.",
      };
    }
    if (deniedTitles.some((needle) => titleLower.includes(needle))) {
      return {
        allowed: false,
        reason: "denied_title",
        message: "Observation is blocked by your window-title denylist.",
      };
    }
  }
  return { allowed: true };
}

export function parseMacWindowListOutput(
  stdout: string,
  options: MacWindowListEligibilityOptions = {},
): MacWindowListResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {
      status: "unavailable",
      reason: "invalid_helper_output",
      message: "Mac snapshot helper returned malformed output.",
    };
  }
  if (!Array.isArray(parsed)) {
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed as { status?: unknown }).status === "unavailable"
    ) {
      const obj = parsed as { reason?: unknown; message?: unknown };
      return {
        status: "unavailable",
        reason: typeof obj.reason === "string" ? obj.reason : "window_list_unavailable",
        message:
          typeof obj.message === "string" ? obj.message : "Could not list eligible macOS windows.",
      };
    }
    return {
      status: "unavailable",
      reason: "invalid_helper_output",
      message: "Mac snapshot helper returned malformed output.",
    };
  }
  const windows: MacEligibleWindow[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (windows.length >= MAX_LISTED_WINDOWS) break;
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const pid = typeof record.pid === "number" ? record.pid : Number.NaN;
    const id = typeof record.id === "number" ? record.id : Number.NaN;
    const bundleId = typeof record.bundleId === "string" ? record.bundleId.trim() : "";
    const ownerName = typeof record.ownerName === "string" ? record.ownerName.trim() : "";
    const title = typeof record.title === "string" ? record.title.trim() : "";
    const verdict = evaluateWindowListEligibility({ pid, id, bundleId, ownerName, title }, options);
    if (!verdict.allowed) continue;
    const key = `${pid}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const cleanedOwner = cleanMetadataText(ownerName, 160);
    if (!cleanedOwner) continue;
    windows.push({
      pid,
      id,
      bundleId,
      ownerName: cleanedOwner,
      title: cleanMetadataText(title, 200),
    });
  }
  return { status: "ok", windows };
}

export function domainMatchesDenied(host: string, deniedDomains: readonly string[]): boolean {
  const lower = host.trim().toLowerCase();
  if (!lower) return false;
  return deniedDomains.some((entry) => {
    const domain = entry.trim().toLowerCase();
    return Boolean(domain) && (lower === domain || lower.endsWith(`.${domain}`));
  });
}

/**
 * Pure policy evaluation mirroring `SnapShot.swift` so unit tests can exhaustively prove
 * bundle, messaging-gesture, browser-origin fail-closed, and TOCTOU tab-switch invariants.
 */
export function evaluateSnapshotEligibility(
  input: MacSnapshotEligibilityInput,
): { allowed: true } | { allowed: false; reason: string; message: string } {
  const bundleLower = (input.bundleId ?? "").trim().toLowerCase();
  const extraDenied = new Set(
    (input.policy?.deniedBundles ?? []).map((b) => b.trim().toLowerCase()).filter(Boolean),
  );
  if (
    bundleLower &&
    (matchesBundleOrSubBundle(bundleLower, DEFAULT_DENIED_BUNDLES) ||
      matchesBundleOrSubBundle(bundleLower, extraDenied))
  ) {
    return {
      allowed: false,
      reason: "denied_app",
      message: `Capture is blocked for ${input.ownerName}.`,
    };
  }
  if (
    !input.allowMessaging &&
    bundleLower &&
    matchesBundleOrSubBundle(bundleLower, MESSAGING_BUNDLES)
  ) {
    return {
      allowed: false,
      reason: "denied_messaging",
      message: `Capture for ${input.ownerName} requires an explicit capture gesture.`,
    };
  }
  const titleLower = input.title.trim().toLowerCase();
  const deniedTitles = (input.policy?.deniedTitles ?? [])
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (titleLower && deniedTitles.some((needle) => titleLower.includes(needle))) {
    return {
      allowed: false,
      reason: "denied_title",
      message: "Capture is blocked by your window-title denylist.",
    };
  }
  const deniedDomains = (input.policy?.deniedDomains ?? [])
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  if (
    bundleLower &&
    matchesBundleOrSubBundle(bundleLower, BROWSER_BUNDLES) &&
    deniedDomains.length > 0
  ) {
    const pre = input.preCaptureOriginHost?.trim().toLowerCase();
    if (!pre) {
      return {
        allowed: false,
        reason: "unverified_browser_origin",
        message: "Could not verify the active browser domain before capture; declined fail-closed.",
      };
    }
    if (domainMatchesDenied(pre, deniedDomains)) {
      return {
        allowed: false,
        reason: "denied_domain",
        message: `Capture is blocked for domain ${pre}.`,
      };
    }
    if (input.postCaptureOriginHost !== undefined) {
      const post = input.postCaptureOriginHost?.trim().toLowerCase();
      if (!post || post !== pre || domainMatchesDenied(post, deniedDomains)) {
        return {
          allowed: false,
          reason: "origin_changed_during_capture",
          message: "The active browser tab changed during capture; discarded fail-closed.",
        };
      }
    }
  }
  return { allowed: true };
}

export function selectFocusSafeWindow<T extends { pid: number; id: number }>(
  zOrderWindows: readonly T[],
  excludePid: number,
  preferredPid?: number,
): T | undefined {
  const eligible = zOrderWindows.filter((w) => w.pid !== excludePid);
  if (preferredPid !== undefined) {
    const preferred = eligible.find((w) => w.pid === preferredPid);
    if (preferred) return preferred;
  }
  return eligible[0];
}

export interface MacRegionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function rectsIntersect(a: MacRegionRect, b: MacRegionRect): boolean {
  return (
    a.width > 0 &&
    a.height > 0 &&
    b.width > 0 &&
    b.height > 0 &&
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

/**
 * Pure region-capture policy evaluation mirroring `SnapShot.swift capture-region`:
 * EVERY on-screen window overlapping the selected rectangle must satisfy denylist,
 * messaging-gesture, browser-origin, and TOCTOU invariants (fail closed).
 */
export function evaluateRegionEligibility(
  rect: MacRegionRect,
  windows: readonly (Omit<MacSnapshotEligibilityInput, "allowMessaging" | "policy"> & {
    pid: number;
    bounds: MacRegionRect;
  })[],
  options: { excludePid: number; allowMessaging: boolean; policy?: MacSnapshotPolicy },
): { allowed: true } | { allowed: false; reason: string; message: string } {
  if (rect.width < 8 || rect.height < 8) {
    return {
      allowed: false,
      reason: "invalid_rect",
      message: "Region rect must have width and height of at least 8 pixels.",
    };
  }
  for (const win of windows) {
    if (win.pid === options.excludePid) continue;
    if (!rectsIntersect(rect, win.bounds)) continue;
    const verdict = evaluateSnapshotEligibility({
      bundleId: win.bundleId,
      ownerName: win.ownerName,
      title: win.title,
      allowMessaging: options.allowMessaging,
      preCaptureOriginHost: win.preCaptureOriginHost,
      postCaptureOriginHost: win.postCaptureOriginHost,
      policy: options.policy,
    });
    if (!verdict.allowed) return verdict;
  }
  return { allowed: true };
}

function splitCsvEnv(value?: string): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parsePolicyFromEnv(env: NodeJS.ProcessEnv = process.env): MacSnapshotPolicy {
  return {
    deniedBundles: splitCsvEnv(env.OVERSEER_SNAPSHOT_DENIED_BUNDLES),
    deniedTitles: splitCsvEnv(env.OVERSEER_SNAPSHOT_DENIED_TITLES),
    deniedDomains: splitCsvEnv(env.OVERSEER_SNAPSHOT_DENIED_DOMAINS),
  };
}

export function resolveMacSnapshotHelperPath(bundleRoot: string): string | undefined {
  const candidates = [
    path.resolve(process.execPath, "..", "overseer-snapshot"),
    path.resolve(bundleRoot, "overseer-snapshot"),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

function invokeMacSnapshotCapture(
  helper: string,
  args: string[],
  timeoutMs: number,
  fallbackError: string,
): Promise<MacSnapshotCaptureResult> {
  return new Promise((resolve) => {
    execFile(
      helper,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 24 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error && !stdout.trim()) {
          resolve({
            status: "unavailable",
            reason: "helper_error",
            message: fallbackError,
          });
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as Record<string, unknown>;
          if (parsed.status === "captured" && typeof parsed.pngBase64 === "string") {
            resolve({
              status: "captured",
              window: parsed.window as MacSnapshotWindow,
              imageWidth: Number(parsed.imageWidth),
              imageHeight: Number(parsed.imageHeight),
              png: Buffer.from(parsed.pngBase64, "base64"),
              ...(typeof parsed.axText === "string" && parsed.axText
                ? { axText: parsed.axText, axTruncated: Boolean(parsed.axTruncated) }
                : {}),
              ...(parsed.pointer && typeof parsed.pointer === "object"
                ? { pointer: parsed.pointer as MacSnapshotPointer }
                : {}),
              capturedAt:
                typeof parsed.capturedAt === "string"
                  ? parsed.capturedAt
                  : new Date().toISOString(),
            });
            return;
          }
          resolve({
            status: "unavailable",
            reason: typeof parsed.reason === "string" ? parsed.reason : "capture_failed",
            message: typeof parsed.message === "string" ? parsed.message : fallbackError,
          });
        } catch {
          resolve({
            status: "unavailable",
            reason: "invalid_helper_output",
            message: "Mac snapshot helper returned malformed output.",
          });
        }
      },
    );
  });
}

export function listEligibleMacWindows(options: {
  bundleRoot: string;
  excludePid?: number;
  policy?: MacSnapshotPolicy;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  resolveHelper?: (bundleRoot: string) => string | undefined;
  execHelper?: (
    helper: string,
    args: string[],
    timeoutMs: number,
  ) => Promise<{ stdout: string; error?: Error | null }>;
}): Promise<MacWindowListResult> {
  if ((options.platform ?? process.platform) !== "darwin") {
    return Promise.resolve({
      status: "unavailable",
      reason: "unsupported_platform",
      message: "Window observation is currently supported on macOS only.",
    });
  }
  const helper = (options.resolveHelper ?? resolveMacSnapshotHelperPath)(options.bundleRoot);
  if (!helper) {
    return Promise.resolve({
      status: "unavailable",
      reason: "helper_missing",
      message: "Mac snapshot helper binary is unavailable.",
    });
  }
  const args = ["list-windows"];
  if (options.excludePid !== undefined) args.push("--exclude-pid", String(options.excludePid));
  if (options.policy?.deniedBundles?.length)
    args.push("--denied-bundles", options.policy.deniedBundles.join(","));
  if (options.policy?.deniedTitles?.length)
    args.push("--denied-titles", options.policy.deniedTitles.join(","));
  if (options.policy?.deniedDomains?.length)
    args.push("--denied-domains", options.policy.deniedDomains.join(","));

  const timeoutMs = options.timeoutMs ?? 6_000;
  const runHelper =
    options.execHelper ??
    ((bin: string, binArgs: string[], timeout: number) =>
      new Promise<{ stdout: string; error?: Error | null }>((resolve) => {
        execFile(bin, binArgs, { timeout, maxBuffer: 1024 * 1024 }, (error, stdout) =>
          resolve({ stdout, error }),
        );
      }));

  return runHelper(helper, args, timeoutMs).then(({ stdout, error }) => {
    if (error) {
      return {
        status: "unavailable",
        reason: "helper_error",
        message: "Could not list eligible macOS windows.",
      };
    }
    return parseMacWindowListOutput(stdout, {
      excludePid: options.excludePid,
      policy: options.policy,
    });
  });
}

export function captureMacWindowSnapshot(options: {
  bundleRoot: string;
  excludePid: number;
  preferredPid?: number;
  allowMessaging: boolean;
  policy?: MacSnapshotPolicy;
  timeoutMs?: number;
}): Promise<MacSnapshotCaptureResult> {
  if (process.platform !== "darwin") {
    return Promise.resolve({
      status: "unavailable",
      reason: "unsupported_platform",
      message: "Window snapshots are currently supported on macOS only.",
    });
  }
  const helper = resolveMacSnapshotHelperPath(options.bundleRoot);
  if (!helper) {
    return Promise.resolve({
      status: "unavailable",
      reason: "helper_missing",
      message: "Mac snapshot helper binary is unavailable.",
    });
  }
  const args = ["capture-window", "--exclude-pid", String(options.excludePid)];
  if (options.preferredPid !== undefined)
    args.push("--preferred-pid", String(options.preferredPid));
  if (options.allowMessaging) args.push("--allow-messaging");
  if (options.policy?.deniedBundles?.length)
    args.push("--denied-bundles", options.policy.deniedBundles.join(","));
  if (options.policy?.deniedTitles?.length)
    args.push("--denied-titles", options.policy.deniedTitles.join(","));
  if (options.policy?.deniedDomains?.length)
    args.push("--denied-domains", options.policy.deniedDomains.join(","));
  return invokeMacSnapshotCapture(
    helper,
    args,
    options.timeoutMs ?? 12_000,
    "Could not capture the active window.",
  );
}

export function captureMacRegionSnapshot(options: {
  bundleRoot: string;
  excludePid: number;
  rect?: MacRegionRect;
  allowMessaging: boolean;
  policy?: MacSnapshotPolicy;
  timeoutMs?: number;
}): Promise<MacSnapshotCaptureResult> {
  if (process.platform !== "darwin") {
    return Promise.resolve({
      status: "unavailable",
      reason: "unsupported_platform",
      message: "Region snapshots are currently supported on macOS only.",
    });
  }
  const helper = resolveMacSnapshotHelperPath(options.bundleRoot);
  if (!helper) {
    return Promise.resolve({
      status: "unavailable",
      reason: "helper_missing",
      message: "Mac snapshot helper binary is unavailable.",
    });
  }
  const args = ["capture-region", "--exclude-pid", String(options.excludePid)];
  if (options.rect) {
    args.push(
      "--rect",
      `${Math.round(options.rect.x)},${Math.round(options.rect.y)},${Math.round(options.rect.width)},${Math.round(options.rect.height)}`,
    );
  }
  if (options.allowMessaging) args.push("--allow-messaging");
  if (options.policy?.deniedBundles?.length)
    args.push("--denied-bundles", options.policy.deniedBundles.join(","));
  if (options.policy?.deniedTitles?.length)
    args.push("--denied-titles", options.policy.deniedTitles.join(","));
  if (options.policy?.deniedDomains?.length)
    args.push("--denied-domains", options.policy.deniedDomains.join(","));
  return invokeMacSnapshotCapture(
    helper,
    args,
    options.timeoutMs ?? 60_000,
    "Could not capture the selected screen region.",
  );
}

export type MacSelectionResult =
  | { status: "selected_text"; text: string; appName: string; windowTitle: string }
  | { status: "unavailable"; reason: string; message: string };

export function readMacSelectedText(options: {
  bundleRoot: string;
  excludePid: number;
  preferredPid?: number;
  policy?: MacSnapshotPolicy;
  timeoutMs?: number;
}): Promise<MacSelectionResult> {
  if (process.platform !== "darwin") {
    return Promise.resolve({
      status: "unavailable",
      reason: "unsupported_platform",
      message: "Selection reading is currently supported on macOS only.",
    });
  }
  const helper = resolveMacSnapshotHelperPath(options.bundleRoot);
  if (!helper) {
    return Promise.resolve({
      status: "unavailable",
      reason: "helper_missing",
      message: "Mac snapshot helper binary is unavailable.",
    });
  }
  const args = ["read-selection", "--exclude-pid", String(options.excludePid)];
  if (options.preferredPid !== undefined)
    args.push("--preferred-pid", String(options.preferredPid));
  if (options.policy?.deniedBundles?.length)
    args.push("--denied-bundles", options.policy.deniedBundles.join(","));
  if (options.policy?.deniedTitles?.length)
    args.push("--denied-titles", options.policy.deniedTitles.join(","));
  if (options.policy?.deniedDomains?.length)
    args.push("--denied-domains", options.policy.deniedDomains.join(","));

  return new Promise((resolve) => {
    execFile(
      helper,
      args,
      { timeout: options.timeoutMs ?? 6_000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error && !stdout.trim()) {
          resolve({
            status: "unavailable",
            reason: "helper_error",
            message: "Could not read highlighted text.",
          });
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as Record<string, unknown>;
          if (parsed.status === "selected_text" && typeof parsed.text === "string") {
            resolve({
              status: "selected_text",
              text: parsed.text,
              appName: typeof parsed.appName === "string" ? parsed.appName : "",
              windowTitle: typeof parsed.windowTitle === "string" ? parsed.windowTitle : "",
            });
            return;
          }
          resolve({
            status: "unavailable",
            reason: typeof parsed.reason === "string" ? parsed.reason : "no_selection",
            message:
              typeof parsed.message === "string"
                ? parsed.message
                : "Nothing is highlighted right now.",
          });
        } catch {
          resolve({
            status: "unavailable",
            reason: "invalid_helper_output",
            message: "Mac snapshot helper returned malformed output.",
          });
        }
      },
    );
  });
}
