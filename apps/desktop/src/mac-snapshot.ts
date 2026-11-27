import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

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
  "com.agilebits.onepassword7",
  "com.agilebits.onepassword-osx",
  "com.apple.keychainaccess",
  "com.bitwarden.desktop",
  "com.apple.securityagent",
  "com.apple.usernotificationcenter",
]);

export const MESSAGING_BUNDLES = new Set([
  "com.apple.mobilesms",
  "org.whispersystems.signal-desktop",
]);

export const BROWSER_BUNDLES = new Set([
  "com.brave.browser",
  "com.brave.browser.beta",
  "com.brave.browser.nightly",
  "com.google.chrome",
  "com.google.chrome.canary",
  "com.apple.safari",
  "com.apple.safaritechnologypreview",
  "company.thebrowser.browser",
  "org.mozilla.firefox",
  "com.microsoft.edgemac",
  "com.vivaldi.vivaldi",
]);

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
  if (bundleLower && (DEFAULT_DENIED_BUNDLES.has(bundleLower) || extraDenied.has(bundleLower))) {
    return {
      allowed: false,
      reason: "denied_app",
      message: `Capture is blocked for ${input.ownerName}.`,
    };
  }
  if (!input.allowMessaging && bundleLower && MESSAGING_BUNDLES.has(bundleLower)) {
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
  if (bundleLower && BROWSER_BUNDLES.has(bundleLower) && deniedDomains.length > 0) {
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
