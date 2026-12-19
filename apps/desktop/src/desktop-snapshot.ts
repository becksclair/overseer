import {
  captureLinuxRegionSnapshot,
  captureLinuxWindowSnapshot,
  listEligibleLinuxWindows,
  readLinuxSelectedText,
  type LinuxSnapshotRuntime,
} from "./linux-snapshot.ts";
import {
  captureMacRegionSnapshot,
  captureMacWindowSnapshot,
  listEligibleMacWindows,
  readMacSelectedText,
  type MacRegionRect,
  type MacSelectionResult,
  type MacSnapshotCaptureResult,
  type MacSnapshotPolicy,
  type MacWindowListResult,
} from "./mac-snapshot.ts";

export function listEligibleDesktopWindows(options: {
  bundleRoot: string;
  excludePid?: number;
  policy?: MacSnapshotPolicy;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  linuxRuntime?: LinuxSnapshotRuntime;
}): Promise<MacWindowListResult> {
  const platform = options.platform ?? process.platform;
  if (platform === "linux") {
    return listEligibleLinuxWindows({
      excludePid: options.excludePid,
      policy: options.policy,
      timeoutMs: options.timeoutMs,
      runtime: options.linuxRuntime,
    });
  }
  return listEligibleMacWindows(options);
}

export function captureDesktopWindowSnapshot(options: {
  bundleRoot: string;
  excludePid: number;
  preferredPid?: number;
  allowMessaging: boolean;
  policy?: MacSnapshotPolicy;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  linuxRuntime?: LinuxSnapshotRuntime;
}): Promise<MacSnapshotCaptureResult> {
  const platform = options.platform ?? process.platform;
  if (platform === "linux") {
    return captureLinuxWindowSnapshot({
      excludePid: options.excludePid,
      preferredPid: options.preferredPid,
      allowMessaging: options.allowMessaging,
      policy: options.policy,
      timeoutMs: options.timeoutMs,
      runtime: options.linuxRuntime,
    });
  }
  return captureMacWindowSnapshot(options);
}

export function captureDesktopRegionSnapshot(options: {
  bundleRoot: string;
  excludePid: number;
  rect?: MacRegionRect;
  allowMessaging: boolean;
  policy?: MacSnapshotPolicy;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  linuxRuntime?: LinuxSnapshotRuntime;
}): Promise<MacSnapshotCaptureResult> {
  const platform = options.platform ?? process.platform;
  if (platform === "linux") {
    return captureLinuxRegionSnapshot({
      bundleRoot: options.bundleRoot,
      excludePid: options.excludePid,
      rect: options.rect,
      allowMessaging: options.allowMessaging,
      policy: options.policy,
      timeoutMs: options.timeoutMs,
      runtime: options.linuxRuntime,
    });
  }
  return captureMacRegionSnapshot(options);
}

export function readDesktopSelectedText(options: {
  bundleRoot: string;
  excludePid: number;
  preferredPid?: number;
  policy?: MacSnapshotPolicy;
  timeoutMs?: number;
  allowPrimarySelectionFallback?: boolean;
  platform?: NodeJS.Platform;
  linuxRuntime?: LinuxSnapshotRuntime;
}): Promise<MacSelectionResult> {
  const platform = options.platform ?? process.platform;
  if (platform === "linux") {
    return readLinuxSelectedText({
      excludePid: options.excludePid,
      preferredPid: options.preferredPid,
      policy: options.policy,
      timeoutMs: options.timeoutMs,
      allowPrimarySelectionFallback: options.allowPrimarySelectionFallback,
      runtime: options.linuxRuntime,
    });
  }
  return readMacSelectedText(options);
}
