/**
 * Svartal Wi-Fi auto-updater and 7-day Personal Team signature renewer for iPadOS.
 *
 * Polls Vesper's stable release record (`stable/release.json`), builds a freshly signed
 * `App.app` from the verified release tag/commit when a newer release is published or when
 * the 7-day Personal Team provisioning profile is within 2 days of expiring, verifies the
 * iPad is idle (either Overseer is not running or local `overseerd` confirms no active
 * session/recent HTTP activity), and pushes the update wirelessly via `xcrun devicectl`.
 */
import { $ } from "bun";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import type { DeviceHealthReport } from "../packages/protocol/src/phone-inbox.ts";
import { resolveAndroidReleaseIdentity } from "./android-release-version";
import { readOptionalReleaseConfig, readReleaseConfig } from "./release-config";

export const DAY_SEC = 86_400;
export const RENEW_WINDOW_SEC = 2 * DAY_SEC;
export const MIN_NEW_LIFE_SEC = 3 * DAY_SEC;
/** Except for a lost account, a failure is told only once the app has less than this left. */
const ALERT_WINDOW_SEC = DAY_SEC;
/** How long an alert that nobody reads stays in the inbox after the app has expired. */
const ALERT_KEEP_SEC = 30 * DAY_SEC;
/** How often the Mac shows its banner again while the daemon takes no report. */
const BANNER_COOLDOWN_SEC = 6 * 3600;
/** A build can fail for a while and then work, so only one that keeps failing is worth a word. */
const BUILD_PATIENCE_SEC = 6 * 3600;
export const DEVICE_VERIFY_INTERVAL_SEC = 6 * 3600;
export const RECENT_ACTIVITY_WINDOW_MS = 60_000;
const PREPARE_REQUEST_MAX_AGE_MS = 30 * 60_000;
export const LAUNCH_AGENT_LABEL = "com.heliasar.overseer.ipad-updater";
export const LEGACY_LAUNCH_AGENT_LABEL = "com.heliasar.overseer.skadi-renew";
export const DEFAULT_BUNDLE_ID = "com.heliasar.overseer";

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const STRICT_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const UDID_RE = /^[A-Za-z0-9-]{8,64}$/;

export interface StableReleaseRecord {
  tag: string;
  version: string;
  commit: string;
  versionCode: number;
}

export interface InstalledIpadApp {
  bundleIdentifier: string;
  version: string;
  bundleVersion: string;
  url: string;
  builtByDeveloper: boolean;
}

export interface IpadReceipt {
  version: string;
  bundleVersion?: string;
  commit?: string | null;
  expires: number;
  url: string;
  updatedAt?: number;
  lastVerifiedAt?: number;
}

export interface IpadUpdaterConfig {
  deviceId: string;
  deviceName: string;
  teamId: string;
  bundleId: string;
  repoPath: string;
  stateDir: string;
  updatesOrigin?: string;
  daemonUrl?: string;
}

export interface DaemonDeviceActivityItem {
  deviceId: string;
  displayName: string | null;
  connected: boolean;
  lastHttpAtMs: number | null;
}

export interface DaemonDeviceActivity {
  nowMs: number;
  devices: DaemonDeviceActivityItem[];
}

export interface ParsedProfile {
  teamIdentifiers: string[];
  provisionedDevices: string[];
  applicationIdentifier: string | null;
  getTaskAllow: boolean;
  localProvision: boolean;
  expirationSec: number;
}

export type SyncDecision =
  | {
      action: "upgrade" | "renew";
      targetTag: string;
      targetVersion: string;
      targetCommit: string | null;
      targetBuildNumber: number;
      minExpirySec: number;
      knownExpirySec: number;
      reason: string;
    }
  | {
      action: "noop";
      knownExpirySec: number;
      reason: string;
    };

export interface IdleEvaluation {
  idle: boolean;
  reason: string;
}

export type UpdaterMode = "sync" | "check" | "prepare" | "install-agent";

export function defaultStateDir(home = homedir()): string {
  const override = process.env.OVERSEER_IPAD_STATE_DIR?.trim();
  if (override) return override;
  return join(home, "Library", "Application Support", "Overseer iPad Updater");
}

export function legacyStateDir(home = homedir()): string {
  return join(home, "Library", "Application Support", "Overseer iPad Renewal");
}

export function defaultConfigPath(stateDir = defaultStateDir()): string {
  return join(stateDir, "config.json");
}

/** The publisher's request to build a release for the iPad while it is still being published. */
export function prepareRequestPath(stateDir = defaultStateDir()): string {
  return join(stateDir, "prepare.json");
}

export function defaultLogsDir(home = homedir()): string {
  return join(home, "Library", "Logs", "Overseer");
}

export function parseSemver(version: string): [number, number, number] | null {
  const match = SEMVER_RE.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new Error(`Invalid semver comparison: ${a} vs ${b}`);
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return 0;
}

export function computeIosBuildNumber(version: string): number {
  return resolveAndroidReleaseIdentity(`v${version}`, "0".repeat(40), version).versionCode;
}

export function parseStableReleaseRecord(raw: unknown): StableReleaseRecord {
  if (!raw || typeof raw !== "object") {
    throw new Error("Stable release record must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  const tag = typeof obj.tag === "string" ? obj.tag.trim() : "";
  const commit = typeof obj.commit === "string" ? obj.commit.trim() : "";
  if (!STRICT_TAG_RE.test(tag)) throw new Error(`Invalid stable release tag: ${tag}`);
  if (!COMMIT_RE.test(commit)) throw new Error(`Invalid stable release commit: ${commit}`);
  const version = tag.slice(1);
  const identity = resolveAndroidReleaseIdentity(tag, commit, version);
  return {
    tag: identity.releaseTag,
    version: identity.versionName,
    commit: identity.sourceCommit,
    versionCode: identity.versionCode,
  };
}

export function normalizeUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

export function receiptMatchesInstalled(
  receipt: IpadReceipt | null,
  installed: Pick<InstalledIpadApp, "version" | "url">,
): boolean {
  if (!receipt) return false;
  return (
    receipt.version === installed.version &&
    normalizeUrl(receipt.url) === normalizeUrl(installed.url)
  );
}

export function canSkipDevicePoll(input: {
  mode: UpdaterMode;
  force: boolean;
  nowSec: number;
  stable: StableReleaseRecord | null;
  receipt: IpadReceipt | null;
}): boolean {
  if (input.mode !== "sync" || input.force) return false;
  if (!input.stable || !input.receipt) return false;
  if (!parseSemver(input.receipt.version)) return false;
  if (compareSemver(input.stable.version, input.receipt.version) > 0) return false;
  if (input.receipt.expires - input.nowSec <= RENEW_WINDOW_SEC) return false;
  const lastVerified = input.receipt.lastVerifiedAt ?? input.receipt.updatedAt ?? 0;
  return input.nowSec - lastVerified < DEVICE_VERIFY_INTERVAL_SEC;
}

export function decideIpadSyncAction(input: {
  nowSec: number;
  force: boolean;
  installed: Pick<InstalledIpadApp, "version" | "bundleVersion" | "url">;
  receipt: IpadReceipt | null;
  cachedProfileExpirySec: number | null;
  stable: StableReleaseRecord | null;
}): SyncDecision {
  const knownExpirySec = receiptMatchesInstalled(input.receipt, input.installed)
    ? input.receipt!.expires
    : (input.cachedProfileExpirySec ?? 0);
  const renewalDue = knownExpirySec - input.nowSec <= RENEW_WINDOW_SEC;
  const minRenewalExpiry = Math.max(knownExpirySec, input.nowSec + MIN_NEW_LIFE_SEC);

  if (input.stable) {
    const cmp = compareSemver(input.stable.version, input.installed.version);
    if (cmp > 0) {
      return {
        action: "upgrade",
        targetTag: input.stable.tag,
        targetVersion: input.stable.version,
        targetCommit: input.stable.commit,
        targetBuildNumber: input.stable.versionCode,
        minExpirySec:
          renewalDue || input.force ? minRenewalExpiry : input.nowSec + RENEW_WINDOW_SEC,
        knownExpirySec,
        reason: `newer stable release ${input.stable.version} (installed ${input.installed.version})`,
      };
    }
    if (cmp === 0 && (renewalDue || input.force)) {
      return {
        action: "renew",
        targetTag: input.stable.tag,
        targetVersion: input.stable.version,
        targetCommit: input.stable.commit,
        targetBuildNumber: input.stable.versionCode,
        minExpirySec: minRenewalExpiry,
        knownExpirySec,
        reason: input.force ? "forced refresh" : "provisioning profile expiring soon",
      };
    }
    if (cmp < 0 && (renewalDue || input.force)) {
      return {
        action: "renew",
        targetTag: `v${input.installed.version}`,
        targetVersion: input.installed.version,
        targetCommit: null,
        targetBuildNumber: computeIosBuildNumber(input.installed.version),
        minExpirySec: minRenewalExpiry,
        knownExpirySec,
        reason: input.force
          ? "forced refresh (installed newer than stable)"
          : "provisioning profile expiring soon (installed newer than stable)",
      };
    }
    return { action: "noop", knownExpirySec, reason: "up to date" };
  }

  if (renewalDue || input.force) {
    return {
      action: "renew",
      targetTag: `v${input.installed.version}`,
      targetVersion: input.installed.version,
      targetCommit: null,
      targetBuildNumber: computeIosBuildNumber(input.installed.version),
      minExpirySec: minRenewalExpiry,
      knownExpirySec,
      reason: input.force
        ? "forced refresh (Vesper unreachable)"
        : "provisioning profile expiring soon (Vesper unreachable)",
    };
  }
  return {
    action: "noop",
    knownExpirySec,
    reason: "Vesper unreachable and renewal not due",
  };
}

export function evaluateDeviceIdle(input: {
  runningProcesses: Array<{ executable?: string }>;
  installedUrl: string;
  deviceName: string;
  activity: DaemonDeviceActivity | null;
  recentActivityWindowMs?: number;
}): IdleEvaluation {
  const windowMs = input.recentActivityWindowMs ?? RECENT_ACTIVITY_WINDOW_MS;
  const parts = normalizeUrl(input.installedUrl).split("/");
  const container = parts.length >= 2 ? parts[parts.length - 2]! : "";
  if (!container) {
    return { idle: false, reason: "Unable to parse installed app container" };
  }
  const processPresent = input.runningProcesses.some((proc) =>
    (proc.executable ?? "").includes(container),
  );
  if (!processPresent) {
    return { idle: true, reason: "Overseer process not running on iPad" };
  }
  if (!input.activity) {
    return { idle: false, reason: "Overseer is running on iPad (daemon activity unavailable)" };
  }
  const needle = input.deviceName.trim().toLowerCase();
  const matched = needle
    ? input.activity.devices.filter((d) => (d.displayName ?? "").trim().toLowerCase() === needle)
    : [];
  const targets = matched.length > 0 ? matched : input.activity.devices;
  if (targets.length === 0) {
    return { idle: false, reason: "Overseer is running on iPad (no enrolled device activity)" };
  }
  for (const device of targets) {
    if (device.connected) {
      return {
        idle: false,
        reason: `Overseer has an active control session (${device.displayName ?? device.deviceId})`,
      };
    }
    if (device.lastHttpAtMs !== null && input.activity.nowMs - device.lastHttpAtMs <= windowMs) {
      return {
        idle: false,
        reason: `Overseer had recent activity (${device.displayName ?? device.deviceId})`,
      };
    }
  }
  return {
    idle: true,
    reason: "Overseer is suspended in background with no active control session",
  };
}

export function profileMatchesTarget(
  profile: ParsedProfile,
  target: { teamId: string; deviceId: string; bundleId: string },
): boolean {
  return (
    profile.teamIdentifiers.length === 1 &&
    profile.teamIdentifiers[0] === target.teamId &&
    profile.provisionedDevices.includes(target.deviceId) &&
    profile.applicationIdentifier === `${target.teamId}.${target.bundleId}` &&
    profile.getTaskAllow === true
  );
}

export interface CandidateMeta {
  version: string;
  buildNumber: number;
  commit: string;
  arcoreKeyHash?: string | null;
}

export function fingerprintArcoreKey(key: string | undefined): string | null {
  const trimmed = key?.trim();
  if (!trimmed) return null;
  return createHash("sha256").update(trimmed).digest("hex");
}

export function candidateMetadataMatches(
  meta: Partial<CandidateMeta>,
  expected: {
    version: string;
    buildNumber: number;
    commit: string | null;
    arcoreKeyHash: string | null;
  },
): meta is CandidateMeta {
  return (
    meta.version === expected.version &&
    meta.buildNumber === expected.buildNumber &&
    typeof meta.commit === "string" &&
    (!expected.commit || meta.commit === expected.commit) &&
    (meta.arcoreKeyHash ?? null) === expected.arcoreKeyHash
  );
}

export function isXcodeSigningAccountError(reason: string): boolean {
  // Only what names the account. A failed download or a missing certificate can have other causes.
  return /\bno accounts: add a new account\b/i.test(reason);
}

/** Signing trouble says nothing against the build folder, so it need not be built from nothing. */
export function keepsBuildCache(reason: string): boolean {
  return /\b(?:no accounts|add a new account|session has expired|authentication failed|no signing certificate|sign in.*xcode)\b/i.test(
    reason,
  );
}

/** A new signed build failed. */
export class IpadBuildError extends Error {}
/** The build is ready, but Overseer is running on the iPad and may be in use. */
export class IpadBusyError extends Error {}
/** The iPad was reached, but the new build did not get onto it. */
export class IpadInstallError extends Error {}

type Problem = "account" | "build" | "busy" | "install" | "device";
/** A signing problem that is still there on the last day is told once more. */
type Report = Problem | "account-last-day" | "build-last-day";
/** These are over as soon as a build is signed. */
const SIGNING_PROBLEMS: string[] = ["account", "build"] satisfies Problem[];

/** How far a run got. What it got past is no longer a problem. */
export type Over = "nothing" | "signing" | "everything";

/**
 * By key: the problem, and when the signature it was about expires. `since` is when a build that was
 * not told yet began to fail. A report is entered as sent before it is, as it can arrive with no
 * answer coming back, and it stays until it has been taken back.
 */
type Told = Record<
  string,
  { since?: number; isSent?: boolean; isTaken?: boolean; isOver?: boolean; bannerAt?: number }
>;

/**
 * Tells the owner why the app is not being renewed: a lost Apple account at once, a build that keeps
 * failing once renewal is due, and anything else when little time is left. Each problem is told once
 * for a signature, and taken back when it no longer holds.
 */
export function renewalAlerts(options: {
  statePath: string;
  deviceName: string;
  nowSec: () => number;
  log: (message: string) => void;
  /** Throws unless the daemon took it, and the next run tries again. */
  report: (report: DeviceHealthReport) => Promise<void>;
  banner: (text: string) => Promise<void>;
}) {
  const { statePath, deviceName, log } = options;
  const readTold = async (): Promise<Told> => {
    try {
      return JSON.parse(await readFile(statePath, "utf8")) ?? {};
    } catch {
      return {};
    }
  };
  /** A state file that cannot be written must not stop a renewal. */
  const save = async (told: Told) => {
    try {
      if (Object.keys(told).length === 0) await rm(statePath, { force: true });
      else await writeFile(statePath, JSON.stringify(told), { mode: 0o600 });
    } catch (error) {
      log(`Could not save what the owner was told: ${(error as Error).message}`);
    }
  };
  const send = async (report: DeviceHealthReport) => {
    try {
      await options.report(report);
      return true;
    } catch (error) {
      log(`Could not tell the owner: ${(error as Error).message}`);
      return false;
    }
  };

  /** Takes back what is over, also what could not be taken back before. */
  const settle = async (over: Over) => {
    const told = await readTold();
    const settled = Object.entries(told).filter(
      ([key, entry]) =>
        entry.isOver ||
        over === "everything" ||
        (over === "signing" &&
          SIGNING_PROBLEMS.includes(key.split(":")[1]!.replace("-last-day", ""))),
    );
    if (settled.length === 0) return;
    for (const [key, entry] of settled) {
      if (!entry.isSent || (await send({ key, alert: null }))) delete told[key];
      else {
        entry.isOver = true;
        delete entry.since;
      }
    }
    await save(told);
  };

  const failed = async (error: Error, receipt: IpadReceipt | null) => {
    await settle("nothing");
    if (!receipt) return;
    const now = options.nowSec();
    const left = receipt.expires - now;
    const isLastDay = left < ALERT_WINDOW_SEC;
    // Only a build says anything about the Apple account.
    const problem: Problem =
      error instanceof IpadBuildError
        ? isXcodeSigningAccountError(error.message)
          ? "account"
          : "build"
        : error instanceof IpadBusyError
          ? "busy"
          : error instanceof IpadInstallError
            ? "install"
            : "device";
    const isDueBuild = problem === "build" && left <= RENEW_WINDOW_SEC;
    // Anything else may still pass by itself while there is time.
    if (problem !== "account" && !isDueBuild && !isLastDay) return;
    const report: Report =
      isLastDay && (problem === "account" || problem === "build") ? `${problem}-last-day` : problem;
    const key = `ipad-renewal:${report}:${receipt.expires}`;
    const told = await readTold();
    const entry = (told[key] ??= {});
    if (entry.isTaken && !entry.isOver) return;
    if (report === "build") {
      entry.since ??= now;
      if (now - entry.since < BUILD_PATIENCE_SEC) return save(told);
    }

    const account = "On Svartal, sign into your Apple account in Xcode → Settings → Accounts.";
    const connect = `Keep ${deviceName} switched on and on the home Wi-Fi near Svartal, or connect it to Svartal with a cable.`;
    const todo = {
      account,
      build:
        "Svartal could not build a new signed app, and the cause is not known. The log is ~/Library/Logs/Overseer/ipad-updater.log.",
      busy: `The new build waits because Overseer is running on ${deviceName}. Close Overseer on ${deviceName}.`,
      install: `Svartal reached ${deviceName} but could not install the new build on it, and the cause is not known. ${connect}`,
      device: `Svartal cannot reach ${deviceName} or read what is installed on it, and the reason is not certain. ${connect}`,
    }[problem];
    const until = new Date(receipt.expires * 1000).toLocaleString("en-GB", {
      dateStyle: "full",
      timeStyle: "short",
    });
    const title = `Overseer on ${deviceName} cannot be renewed`;
    const stops = `The app on ${deviceName} ${receipt.expires > now ? "stops" : "stopped"} opening on ${until}.`;
    const reason =
      error.message.length > 2_000
        ? `${error.message.slice(0, 2_000)} … (cut here, the rest is in the updater's log)`
        : error.message;
    entry.isSent = true;
    await save(told);
    // Sent over one that could not be taken back, it would keep what the owner did with that one.
    const sent =
      !entry.isOver &&
      (await send({
        key,
        alert: {
          title,
          summary: [
            `${todo} The updater then carries on by itself.`,
            stops,
            `Svartal reported: ${reason}`,
          ].join("\n\n"),
          expiresAt: new Date(
            (Math.max(receipt.expires, now) + ALERT_KEEP_SEC) * 1000,
          ).toISOString(),
        },
      }));
    if (sent) entry.isTaken = true;
    else {
      if (now - (entry.bannerAt ?? 0) < BANNER_COOLDOWN_SEC) return;
      await options.banner(`${title}. ${todo} ${stops}`);
      entry.bannerAt = now;
    }
    await save(told);
  };

  return { settle, failed };
}

export function formatXcodebuildFailure(
  exitCode: number,
  stdout: string,
  stderr: string,
  redactValues: string[] = [],
): string {
  let raw = `${stdout}\n${stderr}`;
  for (const secret of redactValues) {
    if (secret) raw = raw.replaceAll(secret, "[redacted]");
  }
  const combined = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const errorDetails: string[] = [];
  const seen = new Set<string>();
  for (const line of combined) {
    const match = /\berror:\s*(.+)$/i.exec(line);
    if (!match) continue;
    const detail = match[1]!
      .replace(/\s*\(in target '[^']+' from project '[^']+'\)\s*$/i, "")
      .trim();
    if (!detail || seen.has(detail)) continue;
    seen.add(detail);
    errorDetails.push(detail);
    if (errorDetails.length >= 4) break;
  }
  if (errorDetails.length > 0) {
    return `xcodebuild failed (${exitCode}): ${errorDetails.join(" | ").slice(0, 400)}`;
  }
  const fallback = combined.slice(-3).join(" | ").slice(0, 400);
  return fallback
    ? `xcodebuild failed (${exitCode}): ${fallback}`
    : `xcodebuild failed (${exitCode})`;
}

export function isSingleDeviceLocalProfile(
  profile: ParsedProfile,
  target: { teamId: string; deviceId: string; bundleId: string },
): boolean {
  return (
    profileMatchesTarget(profile, target) &&
    profile.localProvision &&
    profile.provisionedDevices.length === 1 &&
    profile.provisionedDevices[0] === target.deviceId
  );
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function renderLaunchAgentPlist(options: {
  label?: string;
  bunPath: string;
  scriptPath: string;
  stateDir: string;
  logPath: string;
  pathEnv: string;
  intervalSec?: number;
}): string {
  const label = options.label ?? LAUNCH_AGENT_LABEL;
  const interval = options.intervalSec ?? 900;
  const lockPath = join(options.stateDir, "lock");
  const args = [
    "/usr/bin/lockf",
    "-k",
    "-t",
    "0",
    lockPath,
    options.bunPath,
    "run",
    options.scriptPath,
  ];
  const argXml = args.map((arg) => `\t\t<string>${xmlEscape(arg)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${xmlEscape(label)}</string>
\t<key>ProcessType</key>
\t<string>Interactive</string>
\t<key>Umask</key>
\t<integer>63</integer>
\t<key>EnvironmentVariables</key>
\t<dict>
\t\t<key>PATH</key>
\t\t<string>${xmlEscape(options.pathEnv)}</string>
\t\t<key>OVERSEER_IPAD_UPDATER_LOCKED</key>
\t\t<string>1</string>
\t</dict>
\t<key>ProgramArguments</key>
\t<array>
${argXml}
\t</array>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>StartInterval</key>
\t<integer>${interval}</integer>
\t<key>StandardOutPath</key>
\t<string>${xmlEscape(options.logPath)}</string>
\t<key>StandardErrorPath</key>
\t<string>${xmlEscape(options.logPath)}</string>
</dict>
</plist>
`;
}

export interface SyncDeps {
  nowSec: () => number;
  log: (msg: string) => void;
  readReceipt: () => Promise<IpadReceipt | null>;
  writeReceipt: (receipt: IpadReceipt) => Promise<void>;
  /** Takes back what the run got past. */
  settleAlerts: (over: Over) => Promise<void>;
  fetchStableRelease: () => Promise<StableReleaseRecord>;
  queryInstalledApp: () => Promise<InstalledIpadApp>;
  queryRunningProcesses: () => Promise<Array<{ executable?: string }>>;
  queryDaemonActivity: () => Promise<DaemonDeviceActivity | null>;
  newestCachedProfileExpiry: () => Promise<number | null>;
  prepareCandidate: (plan: Extract<SyncDecision, { action: "upgrade" | "renew" }>) => Promise<{
    appPath: string;
    expiresSec: number;
    commit: string | null;
  }>;
  verifyCandidate: (
    appPath: string,
    expected: { version: string; buildNumber: number },
  ) => Promise<number>;
  installApp: (appPath: string) => Promise<string>;
}

export interface SyncResult {
  outcome: "skipped" | "noop" | "prepared" | "installed" | "checked";
  action?: SyncDecision["action"];
  version?: string;
  expiresSec?: number;
  reason: string;
}

export async function runIpadSync(
  options: {
    mode: Exclude<UpdaterMode, "install-agent">;
    force: boolean;
    deviceName: string;
    targetOverride?: StableReleaseRecord | null;
  },
  deps: SyncDeps,
): Promise<SyncResult> {
  const nowSec = deps.nowSec();
  const receipt = await deps.readReceipt();

  let stable: StableReleaseRecord | null = options.targetOverride ?? null;
  if (!stable) {
    try {
      stable = await deps.fetchStableRelease();
    } catch (error) {
      deps.log(
        `Warning: could not fetch Vesper stable release (${(error as Error).message}); falling back to renewal-only check`,
      );
      stable = null;
    }
  }

  if (canSkipDevicePoll({ mode: options.mode, force: options.force, nowSec, stable, receipt })) {
    await deps.settleAlerts("everything");
    return {
      outcome: "skipped",
      action: "noop",
      version: receipt!.version,
      expiresSec: receipt!.expires,
      reason: "up to date (fast path)",
    };
  }

  const installed = await deps.queryInstalledApp();
  const cachedExpiry = receiptMatchesInstalled(receipt, installed)
    ? null
    : await deps.newestCachedProfileExpiry();

  const decision = decideIpadSyncAction({
    nowSec,
    force: options.force,
    installed,
    receipt,
    cachedProfileExpirySec: cachedExpiry,
    stable,
  });

  if (options.mode === "check") {
    const expStr =
      decision.knownExpirySec > 0
        ? new Date(decision.knownExpirySec * 1000).toISOString()
        : "unknown";
    deps.log(
      `Check: installed=${installed.version} (${installed.bundleVersion}), stable=${stable?.version ?? "unreachable"}, expires=${expStr}, decision=${decision.action} (${decision.reason})`,
    );
    return {
      outcome: "checked",
      action: decision.action,
      version: installed.version,
      expiresSec: decision.knownExpirySec,
      reason: decision.reason,
    };
  }

  if (decision.action === "noop") {
    const nextReceipt: IpadReceipt = {
      version: installed.version,
      bundleVersion: installed.bundleVersion,
      commit: receiptMatchesInstalled(receipt, installed) ? (receipt?.commit ?? null) : null,
      expires: decision.knownExpirySec,
      url: installed.url,
      updatedAt: receiptMatchesInstalled(receipt, installed)
        ? (receipt?.updatedAt ?? nowSec)
        : nowSec,
      lastVerifiedAt: nowSec,
    };
    if (decision.knownExpirySec > 0) {
      await deps.writeReceipt(nextReceipt);
      // Without word of the latest release, a newer one may still be waiting to be built.
      await deps.settleAlerts(stable ? "everything" : "nothing");
    }
    return {
      outcome: "noop",
      action: "noop",
      version: installed.version,
      expiresSec: decision.knownExpirySec,
      reason: decision.reason,
    };
  }

  const build = async () => {
    const candidate = await deps.prepareCandidate(decision);
    const expires = await deps.verifyCandidate(candidate.appPath, {
      version: decision.targetVersion,
      buildNumber: decision.targetBuildNumber,
    });
    if (expires <= decision.minExpirySec) {
      throw new Error("Prepared app provisioning profile is not newer or has too little time left");
    }
    return { ...candidate, verifiedExpiry: expires };
  };
  const { verifiedExpiry, ...prepared } = await build().catch((error: Error) => {
    throw new IpadBuildError(error.message, { cause: error });
  });
  let isInstalled = false;
  const deliver = async (): Promise<SyncResult> => {
    if (options.mode === "prepare") {
      deps.log(
        `Prepared verified ${decision.targetVersion} (${decision.targetBuildNumber}) expiring ${new Date(verifiedExpiry * 1000).toISOString()} (no install)`,
      );
      return {
        outcome: "prepared",
        action: decision.action,
        version: decision.targetVersion,
        expiresSec: verifiedExpiry,
        reason: decision.reason,
      };
    }

    const [processes, activity] = await Promise.all([
      deps.queryRunningProcesses(),
      deps.queryDaemonActivity(),
    ]);
    const idleCheck = evaluateDeviceIdle({
      runningProcesses: processes,
      installedUrl: installed.url,
      deviceName: options.deviceName,
      activity,
    });
    if (!idleCheck.idle) {
      throw new IpadBusyError(idleCheck.reason);
    }

    const recheck = await deps.queryInstalledApp();
    if (
      recheck.version !== installed.version ||
      normalizeUrl(recheck.url) !== normalizeUrl(installed.url)
    ) {
      throw new Error("Installed app on iPad changed during build");
    }

    const expectedInstallUrl = await deps.installApp(prepared.appPath).catch((error: Error) => {
      throw new IpadInstallError(error.message, { cause: error });
    });
    const after = await deps.queryInstalledApp();
    if (
      after.version !== decision.targetVersion ||
      after.bundleVersion !== String(decision.targetBuildNumber) ||
      normalizeUrl(after.url) !== normalizeUrl(expectedInstallUrl) ||
      normalizeUrl(after.url) === normalizeUrl(installed.url)
    ) {
      throw new IpadInstallError(
        `Could not verify installed app after push (got ${after.version}/${after.bundleVersion} at ${after.url})`,
      );
    }

    const finishedNow = deps.nowSec();
    await deps.writeReceipt({
      version: after.version,
      bundleVersion: after.bundleVersion,
      commit: prepared.commit,
      expires: verifiedExpiry,
      url: after.url,
      updatedAt: finishedNow,
      lastVerifiedAt: finishedNow,
    });
    isInstalled = true;
    deps.log(
      `Installed verified ${decision.action} ${after.version} (${after.bundleVersion}) valid until ${new Date(verifiedExpiry * 1000).toISOString()}`,
    );
    return {
      outcome: "installed",
      action: decision.action,
      version: after.version,
      expiresSec: verifiedExpiry,
      reason: decision.reason,
    };
  };
  // Signing works, whether or not the iPad took the build. Alerts are taken back only afterwards, so
  // that a daemon that is slow to answer never holds up the install.
  return deliver().finally(() => deps.settleAlerts(isInstalled ? "everything" : "signing"));
}

/** One run of the updater. Returns its exit code. */
export async function syncAndAlert(
  options: Parameters<typeof runIpadSync>[0],
  deps: SyncDeps,
  alerts: ReturnType<typeof renewalAlerts>,
): Promise<number> {
  try {
    const res = await runIpadSync(options, deps);
    if (res.outcome !== "skipped" && res.outcome !== "checked") {
      deps.log(`Result: ${res.outcome} (${res.reason})`);
    }
    return 0;
  } catch (error) {
    const reason = (error as Error).message || String(error);
    deps.log(`iPad sync deferred: ${reason}`);
    if (options.mode === "sync") await alerts.failed(error as Error, await deps.readReceipt());
    return 1;
  }
}

function timestampLog(msg: string): void {
  console.log(`${new Date().toISOString()} ${msg}`);
}

const PROFILE_PARSER_PY = `
import datetime, json, plistlib, sys
p = plistlib.loads(sys.stdin.buffer.read())
exp = p["ExpirationDate"]
if exp.tzinfo is None:
    exp = exp.replace(tzinfo=datetime.timezone.utc)
ent = p.get("Entitlements") or {}
print(json.dumps({
    "teamIdentifiers": list(p.get("TeamIdentifier") or []),
    "provisionedDevices": list(p.get("ProvisionedDevices") or []),
    "applicationIdentifier": ent.get("application-identifier"),
    "getTaskAllow": bool(ent.get("get-task-allow") is True),
    "localProvision": bool(p.get("LocalProvision") is True),
    "expirationSec": int(exp.timestamp()),
}))
`;

const INFO_PLIST_PARSER_PY = `
import json, plistlib, sys
info = plistlib.loads(sys.stdin.buffer.read())
print(json.dumps({
    "CFBundleIdentifier": info.get("CFBundleIdentifier"),
    "CFBundleShortVersionString": info.get("CFBundleShortVersionString"),
    "CFBundleVersion": str(info.get("CFBundleVersion") or ""),
    "OverseerARCoreAPIKey": str(info.get("OverseerARCoreAPIKey") or ""),
}))
`;

async function parseProvisioningProfile(path: string): Promise<ParsedProfile> {
  const cms = await $`security cms -D -i ${path}`.quiet();
  const parsed = await $`python3 -c ${PROFILE_PARSER_PY} < ${cms.stdout}`.quiet();
  return JSON.parse(parsed.text()) as ParsedProfile;
}

async function parseInfoPlist(path: string): Promise<{
  CFBundleIdentifier: string;
  CFBundleShortVersionString: string;
  CFBundleVersion: string;
  OverseerARCoreAPIKey: string;
}> {
  const raw = await readFile(path);
  const parsed = await $`python3 -c ${INFO_PLIST_PARSER_PY} < ${raw}`.quiet();
  return JSON.parse(parsed.text());
}

/**
 * Runs devicectl and returns its result. The JSON goes to a file of its own, because devicectl can
 * print progress lines on stdout beside it.
 */
export async function devicectlResult<T>(
  args: string[],
  timeoutSec = 60,
  command = ["xcrun", "devicectl"],
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "overseer-devicectl-"));
  const resultPath = join(directory, "result.json");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const proc = Bun.spawn(
      [...command, ...args, "--timeout", String(timeoutSec), "--json-output", resultPath],
      { stdout: "pipe", stderr: "pipe" },
    );
    timer = setTimeout(() => proc.kill(), (timeoutSec + 15) * 1000);

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`devicectl ${args.join(" ")} failed (${exitCode}): ${stderr.trim()}`);
    }
    if (!existsSync(resultPath)) {
      const printed = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
      throw new Error(`devicectl ${args.join(" ")} gave no result: ${printed}`);
    }
    const envelope = JSON.parse(await readFile(resultPath, "utf8")) as { result: T };
    return envelope.result;
  } finally {
    clearTimeout(timer);
    await rm(directory, { recursive: true, force: true });
  }
}

function devicectlJson<T>(deviceId: string, args: string[], timeoutSec?: number): Promise<T> {
  return devicectlResult(["device", ...args, "--device", deviceId], timeoutSec);
}

function readDaemonPort(home = homedir()): number {
  let filePort: string | undefined;
  try {
    filePort = parseEnv(readFileSync(join(home, ".overseer", "daemon.env"), "utf8")).OVERSEER_PORT;
  } catch {
    filePort = undefined;
  }
  const port = Number(process.env.OVERSEER_PORT || filePort || 8787);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 8787;
}

function resolveControlTokenPath(daemonUrl: string, home = homedir()): string | null {
  let port = 8787;
  try {
    const parsed = new URL(daemonUrl);
    if (parsed.port) {
      const n = Number(parsed.port);
      if (Number.isInteger(n) && n > 0 && n <= 65535) port = n;
    }
  } catch {
    port = 8787;
  }
  const dir = join(home, ".overseer");
  if (port !== 8787) {
    const portPath = join(dir, `control-token-${port}`);
    if (existsSync(portPath)) return portPath;
  }
  const defaultPath = join(dir, "control-token");
  return existsSync(defaultPath) ? defaultPath : null;
}

async function fetchDaemonActivity(
  daemonUrl: string,
  home = homedir(),
): Promise<DaemonDeviceActivity | null> {
  const tokenPath = resolveControlTokenPath(daemonUrl, home);
  if (!tokenPath) return null;
  try {
    const token = (await readFile(tokenPath, "utf8")).trim();
    if (!token) return null;
    const response = await fetch(`${daemonUrl}/v1/android/devices/activity`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as Partial<DaemonDeviceActivity>;
    if (typeof body.nowMs !== "number" || !Array.isArray(body.devices)) return null;
    return body as DaemonDeviceActivity;
  } catch {
    return null;
  }
}

/** Puts a report in the inbox of the daemon on this Mac, which alerts the owner's devices. */
export async function reportToDaemon(
  daemonUrl: string,
  report: DeviceHealthReport,
  home = homedir(),
): Promise<void> {
  const tokenPath = resolveControlTokenPath(daemonUrl, home);
  if (!tokenPath) throw new Error("No control token for the daemon");
  const token = (await readFile(tokenPath, "utf8")).trim();
  const response = await fetch(`${daemonUrl}/v1/phone-inbox/device-health`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(report),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`The daemon answered ${response.status}`);
}

async function fetchStableReleaseFromOrigin(origin: string): Promise<StableReleaseRecord> {
  const url = `${origin.replace(/\/+$/, "")}/stable/release.json`;
  const response = await fetch(url, {
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Vesper returned HTTP ${response.status}`);
  }
  const text = await response.text();
  if (text.length > 64 * 1024) throw new Error("Release record unexpectedly large");
  return parseStableReleaseRecord(JSON.parse(text));
}

/** Identifies the pending request, or null when there is none or it has expired. */
async function pendingPrepareRequest(path: string): Promise<number | null> {
  const info = await stat(path).catch(() => null);
  return info && Date.now() - info.mtimeMs <= PREPARE_REQUEST_MAX_AGE_MS ? info.mtimeMs : null;
}

/**
 * Handles the pending request, then syncs. The publisher's wakeups do nothing while a run is in
 * progress, so a request that arrived meanwhile gets another round before the updater exits.
 */
export async function syncUntilNoRequest(deps: {
  pendingRequest: () => Promise<number | null>;
  prepare: (request: number) => Promise<void>;
  clearRequest: () => Promise<void>;
  sync: () => Promise<number>;
}): Promise<number> {
  for (;;) {
    const request = await deps.pendingRequest();
    if (request !== null) await deps.prepare(request);
    const exitCode = await deps.sync();
    const latest = await deps.pendingRequest();
    if (latest === null) return exitCode;
    if (latest === request) {
      await deps.clearRequest();
      return exitCode;
    }
  }
}

/** Wait until a release goes live. Returns false if the publisher gave up first. */
export async function waitForPublishedRelease(
  tag: string,
  deps: {
    requestPending: () => Promise<boolean>;
    fetchStableTag: () => Promise<string>;
    sleep: () => Promise<void>;
  },
): Promise<boolean> {
  for (;;) {
    // Check the request first, so a release that goes live in between is still noticed.
    const pending = await deps.requestPending();
    const stableTag = await deps.fetchStableTag().catch(() => null);
    if (stableTag === tag) return true;
    if (!pending) return false;
    await deps.sleep();
  }
}

function provisioningProfilesDir(home = homedir()): string {
  return join(home, "Library", "Developer", "Xcode", "UserData", "Provisioning Profiles");
}

async function restoreHeldProfiles(stateDir: string, profilesDir: string): Promise<void> {
  const heldDir = join(stateDir, "held");
  if (!existsSync(heldDir)) return;
  for (const name of await readdir(heldDir)) {
    if (!name.endsWith(".mobileprovision")) continue;
    const src = join(heldDir, name);
    const dst = join(profilesDir, name);
    if (!existsSync(dst)) {
      await rename(src, dst);
    } else {
      await unlink(src).catch(() => {});
    }
  }
}

async function discoverAppleTeamId(): Promise<string> {
  const envTeam = process.env.OVERSEER_APPLE_TEAM?.trim();
  if (envTeam) {
    if (!TEAM_ID_RE.test(envTeam)) throw new Error("OVERSEER_APPLE_TEAM must be a 10-char team ID");
    return envTeam;
  }
  const identities = (await $`security find-identity -v -p codesigning`.quiet()).text();
  const matches = identities.match(/"Apple Development:/g) ?? [];
  if (matches.length !== 1) {
    throw new Error("Expected one Apple Development identity; set OVERSEER_APPLE_TEAM");
  }
  const cert = await $`security find-certificate -c ${"Apple Development:"} -p`.quiet();
  const subject = (
    await $`openssl x509 -noout -subject -nameopt sep_multiline < ${cert.stdout}`.quiet()
  ).text();
  const ou = subject
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("OU="))
    ?.slice(3)
    .trim();
  if (!ou || !TEAM_ID_RE.test(ou)) {
    throw new Error("Could not extract Apple Team ID from development certificate");
  }
  return ou;
}

async function discoverDevice(deviceSelector: string): Promise<{ udid: string; name: string }> {
  const { devices } = await devicectlResult<{
    devices: Array<{
      hardwareProperties?: { udid?: string; reality?: string };
      deviceProperties?: { name?: string };
    }>;
  }>(["list", "devices"]);
  const physical = devices.filter(
    (d) => d.hardwareProperties?.reality === "physical" && d.hardwareProperties?.udid,
  );
  const needle = deviceSelector.trim().toLowerCase();
  const found = physical.find(
    (d) =>
      d.hardwareProperties?.udid?.toLowerCase() === needle ||
      d.deviceProperties?.name?.trim().toLowerCase() === needle,
  );
  if (!found || !found.hardwareProperties?.udid) {
    throw new Error(`Could not find paired physical iPad matching "${deviceSelector}"`);
  }
  return {
    udid: found.hardwareProperties.udid,
    name: found.deviceProperties?.name?.trim() || deviceSelector,
  };
}

async function loadUpdaterConfig(stateDir: string): Promise<IpadUpdaterConfig> {
  const cfgPath = defaultConfigPath(stateDir);
  if (!existsSync(cfgPath)) {
    throw new Error(`iPad updater config missing at ${cfgPath}. Run: bun run ios:updater:install`);
  }
  const raw = JSON.parse(await readFile(cfgPath, "utf8")) as Partial<IpadUpdaterConfig>;
  if (!raw.deviceId || !UDID_RE.test(raw.deviceId)) throw new Error("Invalid config.deviceId");
  if (!raw.teamId || !TEAM_ID_RE.test(raw.teamId)) throw new Error("Invalid config.teamId");
  if (!raw.repoPath) throw new Error("Invalid config.repoPath");
  return {
    deviceId: raw.deviceId,
    deviceName: raw.deviceName || "Skadi",
    teamId: raw.teamId,
    bundleId: raw.bundleId || DEFAULT_BUNDLE_ID,
    repoPath: raw.repoPath,
    stateDir,
    updatesOrigin: raw.updatesOrigin,
    daemonUrl: raw.daemonUrl,
  };
}

function resolveUpdatesOrigin(config: IpadUpdaterConfig): string {
  try {
    return readReleaseConfig("OVERSEER_UPDATES_ORIGIN").OVERSEER_UPDATES_ORIGIN;
  } catch (error) {
    if (config.updatesOrigin) return config.updatesOrigin;
    throw error;
  }
}

export async function resolveGitCommitForTarget(
  repoPath: string,
  tag: string,
  expectedCommit: string | null,
): Promise<string> {
  const ref = `refs/tags/${tag}`;
  const resolveRef = async () => {
    const res = await $`git -C ${repoPath} rev-parse --verify ${`${ref}^{commit}`}`
      .quiet()
      .nothrow();
    return res.exitCode === 0 ? res.text().trim() : null;
  };
  let commit = await resolveRef();
  if (!commit || (expectedCommit && commit !== expectedCommit)) {
    await $`git -C ${repoPath} fetch --tags origin`.quiet();
    commit = await resolveRef();
  }
  if (!commit || !COMMIT_RE.test(commit)) {
    throw new Error(`Could not resolve release tag ${tag} in ${repoPath}`);
  }
  if (expectedCommit && commit !== expectedCommit) {
    throw new Error(
      `Tag ${tag} resolves to ${commit}, expected ${expectedCommit} from Vesper release record`,
    );
  }
  const isAncestorOf = async (branchRef: string): Promise<boolean> => {
    const exists = await $`git -C ${repoPath} rev-parse --verify ${branchRef}`.quiet().nothrow();
    if (exists.exitCode !== 0) return false;
    const check = await $`git -C ${repoPath} merge-base --is-ancestor ${commit} ${branchRef}`
      .quiet()
      .nothrow();
    return check.exitCode === 0;
  };
  const hasOriginMain =
    (await $`git -C ${repoPath} rev-parse --verify origin/main`.quiet().nothrow()).exitCode === 0;
  const hasLocalMain =
    (await $`git -C ${repoPath} rev-parse --verify main`.quiet().nothrow()).exitCode === 0;
  if (hasOriginMain || hasLocalMain) {
    const okLocally = (await isAncestorOf("origin/main")) || (await isAncestorOf("main"));
    if (!okLocally) {
      if (hasOriginMain) {
        await $`git -C ${repoPath} fetch origin main`.quiet().nothrow();
      }
      const okAfterFetch = (await isAncestorOf("origin/main")) || (await isAncestorOf("main"));
      if (!okAfterFetch) {
        throw new Error(`Release commit ${commit} is not an ancestor of origin/main or main`);
      }
    }
  }
  return commit;
}

/** Check out a release in a reusable folder, so Bun and Xcode only redo what changed. */
export async function syncBuildWorkspace(
  repoPath: string,
  workspace: string,
  commit: string,
): Promise<void> {
  if (!existsSync(join(workspace, ".git"))) {
    await $`git clone --quiet --shared --no-checkout ${repoPath} ${workspace}`.quiet();
  }
  await $`git -C ${workspace} checkout --quiet --force --detach ${commit}`.quiet();
  await $`git -C ${workspace} clean -ffdxq -e node_modules`.quiet();
}

async function verifyBuiltApp(
  appPath: string,
  config: IpadUpdaterConfig,
  expected: { version: string; buildNumber: number; arcoreKeyHash: string | null },
): Promise<number> {
  await $`codesign --verify --deep --strict ${appPath}`.quiet();
  const info = await parseInfoPlist(join(appPath, "Info.plist"));
  const profile = await parseProvisioningProfile(join(appPath, "embedded.mobileprovision"));
  const arcoreKeyMatch = fingerprintArcoreKey(info.OverseerARCoreAPIKey) === expected.arcoreKeyHash;
  if (
    info.CFBundleIdentifier !== config.bundleId ||
    info.CFBundleShortVersionString !== expected.version ||
    info.CFBundleVersion !== String(expected.buildNumber) ||
    !arcoreKeyMatch ||
    !profileMatchesTarget(profile, {
      teamId: config.teamId,
      deviceId: config.deviceId,
      bundleId: config.bundleId,
    })
  ) {
    throw new Error(
      `Signed build mismatch: got ${info.CFBundleIdentifier} ${info.CFBundleShortVersionString} (${info.CFBundleVersion}, arcoreKeyMatch=${arcoreKeyMatch})`,
    );
  }
  return profile.expirationSec;
}

async function buildCandidateApp(
  config: IpadUpdaterConfig,
  plan: Extract<SyncDecision, { action: "upgrade" | "renew" }>,
  nowSec: number,
  log: (msg: string) => void,
  arcoreIosKey: string | undefined,
): Promise<{ appPath: string; expiresSec: number; commit: string }> {
  const candidatePath = join(config.stateDir, "candidate.app");
  const candidateMetaPath = join(config.stateDir, "candidate.json");
  const profilesDir = provisioningProfilesDir();
  const expectedArcoreKeyHash = fingerprintArcoreKey(arcoreIosKey);

  if (existsSync(candidatePath) && existsSync(candidateMetaPath)) {
    try {
      const meta = JSON.parse(await readFile(candidateMetaPath, "utf8")) as Partial<CandidateMeta>;
      if (
        candidateMetadataMatches(meta, {
          version: plan.targetVersion,
          buildNumber: plan.targetBuildNumber,
          commit: plan.targetCommit,
          arcoreKeyHash: expectedArcoreKeyHash,
        })
      ) {
        const exp = await verifyBuiltApp(candidatePath, config, {
          version: plan.targetVersion,
          buildNumber: plan.targetBuildNumber,
          arcoreKeyHash: expectedArcoreKeyHash,
        });
        if (exp > plan.minExpirySec) {
          log(
            `Reusing verified candidate ${meta.version} (${meta.buildNumber}) expiring ${new Date(exp * 1000).toISOString()}`,
          );
          return { appPath: candidatePath, expiresSec: exp, commit: meta.commit };
        }
      }
    } catch {
      await rm(candidatePath, { recursive: true, force: true }).catch(() => {});
    }
  }

  const commit = await resolveGitCommitForTarget(
    config.repoPath,
    plan.targetTag,
    plan.targetCommit,
  );
  // Xcode ties its build output to absolute paths, so these must stay the same between releases.
  const workspace = join(config.stateDir, "workspace");
  const derivedData = join(config.stateDir, "derived");
  const xcconfigPath = join(config.stateDir, "arcore.xcconfig");
  const heldDir = join(config.stateDir, "held");
  await mkdir(heldDir, { recursive: true, mode: 0o700 });

  try {
    log(`Building ${plan.targetVersion} for the iPad`);
    await syncBuildWorkspace(config.repoPath, workspace, commit);

    const pkg = JSON.parse(await readFile(join(workspace, "package.json"), "utf8")) as {
      version: string;
    };
    if (pkg.version !== plan.targetVersion) {
      throw new Error(
        `Release package.json version (${pkg.version}) does not match target ${plan.targetVersion}`,
      );
    }

    await $`bun install --frozen-lockfile`.cwd(workspace).quiet();
    await $`bun run ios:sync`.cwd(workspace).quiet();
    log("Synced web app, starting Xcode");

    // Xcode reuses cached profiles even near expiry, so temporarily hold only the matching Skadi-only Personal Team profile.
    if (existsSync(profilesDir)) {
      for (const name of await readdir(profilesDir)) {
        if (!name.endsWith(".mobileprovision")) continue;
        const fullPath = join(profilesDir, name);
        let parsed: ParsedProfile;
        try {
          parsed = await parseProvisioningProfile(fullPath);
        } catch {
          continue;
        }
        if (
          isSingleDeviceLocalProfile(parsed, {
            teamId: config.teamId,
            deviceId: config.deviceId,
            bundleId: config.bundleId,
          }) &&
          parsed.expirationSec <= plan.minExpirySec
        ) {
          const backupPath = join(config.stateDir, `${name}.backup`);
          if (!existsSync(backupPath)) {
            await copyFile(fullPath, backupPath);
          }
          await rename(fullPath, join(heldDir, name));
        }
      }
    }

    const configuration = "Release";
    const builtApp = join(derivedData, `Build/Products/${configuration}-iphoneos/App.app`);
    // Assemble the bundle from scratch so nothing from an earlier release can remain in it.
    await rm(builtApp, { recursive: true, force: true });
    const xcconfigArgs: string[] = [];
    if (arcoreIosKey) {
      await writeFile(xcconfigPath, `OVERSEER_ARCORE_IOS_API_KEY = ${arcoreIosKey}\n`, {
        mode: 0o600,
      });
      xcconfigArgs.push("-xcconfig", xcconfigPath);
    }

    const xcodeProc = Bun.spawn(
      [
        "xcodebuild",
        "-quiet",
        "-project",
        "apps/android/ios/App/App.xcodeproj",
        "-scheme",
        "App",
        "-configuration",
        configuration,
        "-destination",
        `platform=iOS,id=${config.deviceId}`,
        "-derivedDataPath",
        derivedData,
        ...xcconfigArgs,
        "-allowProvisioningUpdates",
        "-allowProvisioningDeviceRegistration",
        `DEVELOPMENT_TEAM=${config.teamId}`,
        `MARKETING_VERSION=${plan.targetVersion}`,
        `CURRENT_PROJECT_VERSION=${plan.targetBuildNumber}`,
        "build",
      ],
      { cwd: workspace, stdout: "pipe", stderr: "pipe" },
    );
    const [xcodeStdout, xcodeStderr, xcodeExit] = await Promise.all([
      new Response(xcodeProc.stdout).text(),
      new Response(xcodeProc.stderr).text(),
      xcodeProc.exited,
    ]);
    if (xcodeExit !== 0) {
      throw new Error(
        formatXcodebuildFailure(
          xcodeExit,
          xcodeStdout,
          xcodeStderr,
          arcoreIosKey ? [arcoreIosKey] : [],
        ),
      );
    }

    const expiresSec = await verifyBuiltApp(builtApp, config, {
      version: plan.targetVersion,
      buildNumber: plan.targetBuildNumber,
      arcoreKeyHash: expectedArcoreKeyHash,
    });
    if (expiresSec <= plan.minExpirySec) {
      throw new Error(
        `Xcode signed with a profile expiring ${new Date(expiresSec * 1000).toISOString()}, which does not extend past minimum`,
      );
    }

    await rm(heldDir, { recursive: true, force: true });
    for (const name of await readdir(config.stateDir)) {
      if (!name.endsWith(".mobileprovision.backup")) continue;
      const p = join(config.stateDir, name);
      const info = await stat(p).catch(() => null);
      if (info && info.mtimeMs / 1000 < nowSec - 21 * DAY_SEC) {
        await unlink(p).catch(() => {});
      }
    }

    const stagingApp = join(config.stateDir, `candidate-next-${process.pid}.app`);
    await rm(stagingApp, { recursive: true, force: true });
    await rename(builtApp, stagingApp);
    await rm(candidatePath, { recursive: true, force: true });
    await rename(stagingApp, candidatePath);
    const metaTmp = `${candidateMetaPath}.tmp`;
    await writeFile(
      metaTmp,
      `${JSON.stringify({
        version: plan.targetVersion,
        buildNumber: plan.targetBuildNumber,
        commit,
        expires: expiresSec,
        arcoreKeyHash: expectedArcoreKeyHash,
      })}\n`,
      { mode: 0o600 },
    );
    await rename(metaTmp, candidateMetaPath);
    log(
      `Prepared verified ${plan.targetVersion} (${plan.targetBuildNumber}) expiring ${new Date(expiresSec * 1000).toISOString()}`,
    );
    return { appPath: candidatePath, expiresSec, commit };
  } catch (error) {
    await restoreHeldProfiles(config.stateDir, profilesDir);
    // A damaged cache must not fail every retry. Signing trouble has nothing to do with it.
    if (!keepsBuildCache((error as Error).message)) {
      await Promise.all(
        [workspace, derivedData].map((path) => rm(path, { recursive: true, force: true })),
      );
    }
    throw error;
  } finally {
    await rm(xcconfigPath, { force: true });
  }
}

async function installLaunchAgent(args: string[]): Promise<void> {
  const home = homedir();
  const stateDir = defaultStateDir(home);
  const logsDir = defaultLogsDir(home);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(logsDir, { recursive: true, mode: 0o700 });

  const deviceFlagIdx = args.indexOf("--device");
  const deviceSelector =
    (deviceFlagIdx !== -1 ? args[deviceFlagIdx + 1] : undefined) ||
    process.env.OVERSEER_IPAD_DEVICE ||
    "Skadi";
  const repoFlagIdx = args.indexOf("--repo");
  const repoPath = resolve(
    (repoFlagIdx !== -1 ? args[repoFlagIdx + 1] : undefined) ||
      process.env.OVERSEER_IPAD_REPO ||
      join(home, "projects", "overseer"),
  );
  if (!existsSync(join(repoPath, ".git"))) {
    throw new Error(`Repo checkout not found at ${repoPath}`);
  }

  const device = await discoverDevice(deviceSelector);
  const teamId = await discoverAppleTeamId();
  const { OVERSEER_UPDATES_ORIGIN: updatesOrigin } = readReleaseConfig("OVERSEER_UPDATES_ORIGIN");
  const daemonUrl = `http://127.0.0.1:${readDaemonPort(home)}`;

  const config: IpadUpdaterConfig = {
    deviceId: device.udid,
    deviceName: device.name,
    teamId,
    bundleId: DEFAULT_BUNDLE_ID,
    repoPath,
    stateDir,
    updatesOrigin,
    daemonUrl,
  };
  const cfgTmp = `${defaultConfigPath(stateDir)}.tmp`;
  await writeFile(cfgTmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await rename(cfgTmp, defaultConfigPath(stateDir));

  const receiptPath = join(stateDir, "installed.json");
  const legacyReceipt = join(legacyStateDir(home), "installed.json");
  if (!existsSync(receiptPath) && existsSync(legacyReceipt)) {
    await copyFile(legacyReceipt, receiptPath);
  }

  const bunPath =
    (await $`mise which bun`.cwd(repoPath).quiet().nothrow()).text().trim() ||
    Bun.which("bun") ||
    join(home, ".bun", "bin", "bun");
  const scriptPath = join(repoPath, "scripts", "ipad-updater.ts");
  const logPath = join(logsDir, "ipad-updater.log");
  const pathEnv = [
    join(home, ".local", "share", "mise", "shims"),
    join(home, ".bun", "bin"),
    "/opt/homebrew/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":");

  const plistContent = renderLaunchAgentPlist({
    bunPath,
    scriptPath,
    stateDir,
    logPath,
    pathEnv,
    intervalSec: 900,
  });

  const launchAgentsDir = join(home, "Library", "LaunchAgents");
  await mkdir(launchAgentsDir, { recursive: true });
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("macOS UID unavailable");

  const legacyPlist = join(launchAgentsDir, `${LEGACY_LAUNCH_AGENT_LABEL}.plist`);
  if (existsSync(legacyPlist)) {
    await $`launchctl bootout ${`gui/${uid}/${LEGACY_LAUNCH_AGENT_LABEL}`}`.quiet().nothrow();
    await unlink(legacyPlist).catch(() => {});
  }

  const plistPath = join(launchAgentsDir, `${LAUNCH_AGENT_LABEL}.plist`);
  await $`launchctl bootout ${`gui/${uid}/${LAUNCH_AGENT_LABEL}`}`.quiet().nothrow();
  await writeFile(plistPath, plistContent, { mode: 0o600 });
  await $`launchctl bootstrap ${`gui/${uid}`} ${plistPath}`.quiet();

  timestampLog(
    `Installed LaunchAgent ${LAUNCH_AGENT_LABEL} for ${device.name} (${device.udid}) using repo ${repoPath}`,
  );
}

async function runCli(argv: string[]): Promise<number> {
  if (argv.includes("--install-agent")) {
    await installLaunchAgent(argv);
    return 0;
  }

  const stateDir = defaultStateDir();
  await mkdir(stateDir, { recursive: true, mode: 0o700 });

  if (process.env.OVERSEER_IPAD_UPDATER_LOCKED !== "1" && existsSync("/usr/bin/lockf")) {
    const lockPath = join(stateDir, "lock");
    const child = Bun.spawn(
      [
        "/usr/bin/lockf",
        "-k",
        "-t",
        "0",
        lockPath,
        process.execPath,
        "run",
        import.meta.path,
        ...argv,
      ],
      {
        env: { ...process.env, OVERSEER_IPAD_UPDATER_LOCKED: "1" },
        stdout: "inherit",
        stderr: "inherit",
      },
    );
    const code = await child.exited;
    if (code === 75) {
      timestampLog("Another iPad updater run is already in progress; skipping.");
      return 0;
    }
    return code;
  }

  const mode: Exclude<UpdaterMode, "install-agent"> = argv.includes("--check")
    ? "check"
    : argv.includes("--prepare")
      ? "prepare"
      : "sync";
  const force = argv.includes("--force");
  const targetTagIdx = argv.indexOf("--target-tag");
  const targetTag = targetTagIdx !== -1 ? argv[targetTagIdx + 1] : undefined;

  const config = await loadUpdaterConfig(stateDir);
  const profilesDir = provisioningProfilesDir();
  await restoreHeldProfiles(stateDir, profilesDir);

  const receiptPath = join(stateDir, "installed.json");
  const alertPath = join(stateDir, "warning");
  const origin = resolveUpdatesOrigin(config);
  const daemonUrl = config.daemonUrl ?? `http://127.0.0.1:${readDaemonPort()}`;

  let targetOverride: StableReleaseRecord | null = null;
  if (targetTag) {
    const stable = await fetchStableReleaseFromOrigin(origin);
    if (stable.tag !== targetTag) {
      throw new Error(
        `Requested --target-tag ${targetTag} does not match Vesper stable ${stable.tag}`,
      );
    }
    targetOverride = stable;
  }

  const alerts = renewalAlerts({
    statePath: alertPath,
    deviceName: config.deviceName,
    nowSec: () => Math.floor(Date.now() / 1000),
    log: timestampLog,
    report: (report) => reportToDaemon(daemonUrl, report),
    banner: async (text) => {
      await $`osascript -e ${`display notification ${JSON.stringify(text)} with title "Overseer iPad update needs attention"`}`
        .quiet()
        .nothrow();
    },
  });

  const deps: SyncDeps = {
    nowSec: () => Math.floor(Date.now() / 1000),
    log: timestampLog,
    readReceipt: async () => {
      if (!existsSync(receiptPath)) return null;
      try {
        return JSON.parse(await readFile(receiptPath, "utf8")) as IpadReceipt;
      } catch {
        return null;
      }
    },
    writeReceipt: async (receipt) => {
      const tmp = `${receiptPath}.tmp`;
      await writeFile(tmp, `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
      await rename(tmp, receiptPath);
    },
    settleAlerts: alerts.settle,
    fetchStableRelease: () => fetchStableReleaseFromOrigin(origin),
    queryInstalledApp: async () => {
      const result = await devicectlJson<{ apps: InstalledIpadApp[] }>(config.deviceId, [
        "info",
        "apps",
        "--bundle-id",
        config.bundleId,
      ]);
      const apps = result.apps ?? [];
      if (
        apps.length !== 1 ||
        apps[0]!.bundleIdentifier !== config.bundleId ||
        !apps[0]!.builtByDeveloper
      ) {
        throw new Error(
          `No matching developer-signed ${config.bundleId} install on ${config.deviceName}`,
        );
      }
      const app = apps[0]!;
      if (!parseSemver(app.version)) {
        throw new Error(`Unexpected installed version on ${config.deviceName}: ${app.version}`);
      }
      return app;
    },
    queryRunningProcesses: async () => {
      const result = await devicectlJson<{
        runningProcesses: Array<{ executable?: string }>;
      }>(config.deviceId, ["info", "processes"]);
      return result.runningProcesses ?? [];
    },
    queryDaemonActivity: () => fetchDaemonActivity(daemonUrl),
    newestCachedProfileExpiry: async () => {
      if (!existsSync(profilesDir)) return null;
      let newest = 0;
      for (const name of await readdir(profilesDir)) {
        if (!name.endsWith(".mobileprovision")) continue;
        try {
          const parsed = await parseProvisioningProfile(join(profilesDir, name));
          if (
            profileMatchesTarget(parsed, {
              teamId: config.teamId,
              deviceId: config.deviceId,
              bundleId: config.bundleId,
            }) &&
            parsed.expirationSec > newest
          ) {
            newest = parsed.expirationSec;
          }
        } catch {
          continue;
        }
      }
      return newest > 0 ? newest : null;
    },
    prepareCandidate: (plan) =>
      buildCandidateApp(
        config,
        plan,
        Math.floor(Date.now() / 1000),
        timestampLog,
        readOptionalReleaseConfig("OVERSEER_ARCORE_IOS_API_KEY").OVERSEER_ARCORE_IOS_API_KEY,
      ),
    verifyCandidate: (appPath, expected) =>
      verifyBuiltApp(appPath, config, {
        ...expected,
        arcoreKeyHash: fingerprintArcoreKey(
          readOptionalReleaseConfig("OVERSEER_ARCORE_IOS_API_KEY").OVERSEER_ARCORE_IOS_API_KEY,
        ),
      }),
    installApp: async (appPath) => {
      const result = await devicectlJson<{
        installedApplications: Array<{ bundleID: string; installationURL: string }>;
      }>(config.deviceId, ["install", "app", appPath], 120);
      const match = (result.installedApplications ?? []).find(
        (a) => a.bundleID === config.bundleId,
      );
      if (!match?.installationURL) {
        throw new Error("devicectl did not return an installationURL for Overseer");
      }
      return match.installationURL;
    },
  };

  const sync = () =>
    syncAndAlert({ mode, force, deviceName: config.deviceName, targetOverride }, deps, alerts);
  if (mode !== "sync" || targetTag) return sync();

  const requestPath = prepareRequestPath(stateDir);
  const pendingRequest = () => pendingPrepareRequest(requestPath);
  return syncUntilNoRequest({
    pendingRequest,
    prepare: async (request) => {
      let release: StableReleaseRecord;
      try {
        release = parseStableReleaseRecord(JSON.parse(await readFile(requestPath, "utf8")));
      } catch (error) {
        timestampLog(`Ignoring unreadable build request: ${(error as Error).message}`);
        return;
      }

      try {
        await runIpadSync(
          { mode: "prepare", force, deviceName: config.deviceName, targetOverride: release },
          deps,
        );
      } catch (error) {
        timestampLog(`Early iPad build deferred: ${(error as Error).message}`);
      }

      // Wait even after a failed build, so the sync that follows sees the new release.
      const live = await waitForPublishedRelease(release.tag, {
        requestPending: async () => (await pendingRequest()) === request,
        fetchStableTag: async () => (await deps.fetchStableRelease()).tag,
        sleep: () => Bun.sleep(2_000),
      });
      timestampLog(`${release.tag} ${live ? "is live" : "was not published"}`);
    },
    clearRequest: () => unlink(requestPath).catch(() => {}),
    sync,
  });
}

if (import.meta.main) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exit(exitCode);
}
