import { describe, expect, test } from "bun:test";
import { $ } from "bun";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALERT_WINDOW_SEC,
  candidateMetadataMatches,
  canSkipDevicePoll,
  compareSemver,
  computeIosBuildNumber,
  DAY_SEC,
  decideIpadSyncAction,
  evaluateDeviceIdle,
  fingerprintArcoreKey,
  formatIpadFailureNotification,
  formatXcodebuildFailure,
  isSingleDeviceLocalProfile,
  isXcodeSigningAccountError,
  MIN_NEW_LIFE_SEC,
  parseStableReleaseRecord,
  profileMatchesTarget,
  renderLaunchAgentPlist,
  RENEW_WINDOW_SEC,
  resolveGitCommitForTarget,
  runIpadSync,
  shouldNotifyIpadFailure,
  syncBuildWorkspace,
  syncUntilNoRequest,
  waitForPublishedRelease,
  type DaemonDeviceActivity,
  type InstalledIpadApp,
  type IpadReceipt,
  type ParsedProfile,
  type StableReleaseRecord,
  type SyncDeps,
} from "./ipad-updater";

const NOW = 2_000_000_000;
const OLD_URL = "file:///private/var/containers/Bundle/Application/11111111-OLD/App.app/";
const NEW_URL = "file:///private/var/containers/Bundle/Application/22222222-NEW/App.app/";
const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);

function makeStable(version: string, commit = COMMIT_B): StableReleaseRecord {
  return parseStableReleaseRecord({ tag: `v${version}`, commit });
}

function makeInstalled(version: string, url = OLD_URL): InstalledIpadApp {
  return {
    bundleIdentifier: "com.heliasar.overseer",
    version,
    bundleVersion: String(computeIosBuildNumber(version)),
    url,
    builtByDeveloper: true,
  };
}

describe("ipad-updater pure logic", () => {
  test("compares semver numerically and computes monotonic iOS build numbers", () => {
    expect(compareSemver("10.3.0", "10.3.0")).toBe(0);
    expect(compareSemver("10.10.0", "10.3.0")).toBe(1);
    expect(compareSemver("10.3.0", "10.3.1")).toBe(-1);
    expect(computeIosBuildNumber("10.3.0")).toBe(10_003_001);
    expect(computeIosBuildNumber("10.4.0")).toBe(10_004_001);
  });

  test("validates Vesper stable release records strictly", () => {
    const parsed = parseStableReleaseRecord({ tag: "v10.4.0", commit: COMMIT_A });
    expect(parsed).toEqual({
      tag: "v10.4.0",
      version: "10.4.0",
      commit: COMMIT_A,
      versionCode: 10_004_001,
    });
    expect(() => parseStableReleaseRecord({ tag: "10.4.0", commit: COMMIT_A })).toThrow();
    expect(() => parseStableReleaseRecord({ tag: "v10.4.0", commit: "not-a-sha" })).toThrow();
  });

  test("fast-path skips waking iPad only when up to date, fresh, and recently verified", () => {
    const stable = makeStable("10.3.0");
    const freshReceipt: IpadReceipt = {
      version: "10.3.0",
      expires: NOW + 4 * DAY_SEC,
      url: OLD_URL,
      lastVerifiedAt: NOW - 3600,
    };
    expect(
      canSkipDevicePoll({ mode: "sync", force: false, nowSec: NOW, stable, receipt: freshReceipt }),
    ).toBe(true);
    expect(
      canSkipDevicePoll({
        mode: "sync",
        force: false,
        nowSec: NOW,
        stable: makeStable("10.4.0"),
        receipt: freshReceipt,
      }),
    ).toBe(false);
    expect(
      canSkipDevicePoll({
        mode: "sync",
        force: false,
        nowSec: NOW,
        stable,
        receipt: { ...freshReceipt, expires: NOW + 2 * DAY_SEC },
      }),
    ).toBe(false);
    expect(
      canSkipDevicePoll({
        mode: "sync",
        force: false,
        nowSec: NOW,
        stable,
        receipt: { ...freshReceipt, lastVerifiedAt: NOW - 7 * 3600 },
      }),
    ).toBe(false);
    expect(
      canSkipDevicePoll({
        mode: "check",
        force: false,
        nowSec: NOW,
        stable,
        receipt: freshReceipt,
      }),
    ).toBe(false);
    expect(
      canSkipDevicePoll({ mode: "sync", force: true, nowSec: NOW, stable, receipt: freshReceipt }),
    ).toBe(false);
  });

  test("decides upgrade, renew, never-downgrade, and Vesper-offline fallback accurately", () => {
    const receipt: IpadReceipt = {
      version: "10.3.0",
      expires: NOW + 5 * DAY_SEC,
      url: OLD_URL,
    };

    const upgrade = decideIpadSyncAction({
      nowSec: NOW,
      force: false,
      installed: makeInstalled("10.3.0"),
      receipt,
      cachedProfileExpirySec: null,
      stable: makeStable("10.4.0"),
    });
    expect(upgrade.action).toBe("upgrade");
    if (upgrade.action === "upgrade") {
      expect(upgrade.targetTag).toBe("v10.4.0");
      expect(upgrade.targetCommit).toBe(COMMIT_B);
      expect(upgrade.targetBuildNumber).toBe(10_004_001);
      expect(upgrade.minExpirySec).toBe(NOW + RENEW_WINDOW_SEC);
    }

    const midWindowUpgrade = decideIpadSyncAction({
      nowSec: NOW,
      force: false,
      installed: makeInstalled("10.21.0"),
      receipt: { version: "10.21.0", expires: NOW + 2.5 * DAY_SEC, url: OLD_URL },
      cachedProfileExpirySec: null,
      stable: makeStable("10.27.0"),
    });
    expect(midWindowUpgrade.action).toBe("upgrade");
    if (midWindowUpgrade.action === "upgrade") {
      expect(midWindowUpgrade.minExpirySec).toBe(NOW + RENEW_WINDOW_SEC);
      expect(NOW + 2.5 * DAY_SEC).toBeGreaterThan(midWindowUpgrade.minExpirySec);
    }

    const dueUpgrade = decideIpadSyncAction({
      nowSec: NOW,
      force: false,
      installed: makeInstalled("10.21.0"),
      receipt: { version: "10.21.0", expires: NOW + 1.5 * DAY_SEC, url: OLD_URL },
      cachedProfileExpirySec: null,
      stable: makeStable("10.27.0"),
    });
    expect(dueUpgrade.action).toBe("upgrade");
    if (dueUpgrade.action === "upgrade") {
      expect(dueUpgrade.minExpirySec).toBe(NOW + MIN_NEW_LIFE_SEC);
    }

    const forcedUpgrade = decideIpadSyncAction({
      nowSec: NOW,
      force: true,
      installed: makeInstalled("10.21.0"),
      receipt: { version: "10.21.0", expires: NOW + 2.5 * DAY_SEC, url: OLD_URL },
      cachedProfileExpirySec: null,
      stable: makeStable("10.27.0"),
    });
    expect(forcedUpgrade.action).toBe("upgrade");
    if (forcedUpgrade.action === "upgrade") {
      expect(forcedUpgrade.minExpirySec).toBe(NOW + MIN_NEW_LIFE_SEC);
    }

    const noop = decideIpadSyncAction({
      nowSec: NOW,
      force: false,
      installed: makeInstalled("10.3.0"),
      receipt,
      cachedProfileExpirySec: null,
      stable: makeStable("10.3.0"),
    });
    expect(noop.action).toBe("noop");

    const renew = decideIpadSyncAction({
      nowSec: NOW,
      force: false,
      installed: makeInstalled("10.3.0"),
      receipt: { ...receipt, expires: NOW + 2 * DAY_SEC },
      cachedProfileExpirySec: null,
      stable: makeStable("10.3.0"),
    });
    expect(renew.action).toBe("renew");

    const newerLocalOk = decideIpadSyncAction({
      nowSec: NOW,
      force: false,
      installed: makeInstalled("10.5.0"),
      receipt: { version: "10.5.0", expires: NOW + 5 * DAY_SEC, url: OLD_URL },
      cachedProfileExpirySec: null,
      stable: makeStable("10.3.0"),
    });
    expect(newerLocalOk.action).toBe("noop");

    const newerLocalExpiring = decideIpadSyncAction({
      nowSec: NOW,
      force: false,
      installed: makeInstalled("10.5.0"),
      receipt: { version: "10.5.0", expires: NOW + DAY_SEC, url: OLD_URL },
      cachedProfileExpirySec: null,
      stable: makeStable("10.3.0"),
    });
    expect(newerLocalExpiring.action).toBe("renew");
    if (newerLocalExpiring.action === "renew") {
      expect(newerLocalExpiring.targetVersion).toBe("10.5.0");
    }

    const offlineRenew = decideIpadSyncAction({
      nowSec: NOW,
      force: false,
      installed: makeInstalled("10.3.0"),
      receipt: { ...receipt, expires: NOW + DAY_SEC },
      cachedProfileExpirySec: null,
      stable: null,
    });
    expect(offlineRenew.action).toBe("renew");

    const staleReceiptFreshCache = decideIpadSyncAction({
      nowSec: NOW,
      force: false,
      installed: makeInstalled("10.3.0"),
      receipt: { version: "8.1.0", expires: NOW + 100, url: NEW_URL },
      cachedProfileExpirySec: NOW + 4 * DAY_SEC,
      stable: makeStable("10.3.0"),
    });
    expect(staleReceiptFreshCache.action).toBe("noop");
  });

  test("evaluates device idle state safely across not-running, suspended, active, and offline daemon", () => {
    const running = [{ executable: `${OLD_URL}App` }];

    expect(
      evaluateDeviceIdle({
        runningProcesses: [],
        installedUrl: OLD_URL,
        deviceName: "Skadi",
        activity: null,
      }).idle,
    ).toBe(true);

    expect(
      evaluateDeviceIdle({
        runningProcesses: running,
        installedUrl: OLD_URL,
        deviceName: "Skadi",
        activity: null,
      }).idle,
    ).toBe(false);

    const idleActivity: DaemonDeviceActivity = {
      nowMs: 1_000_000,
      devices: [
        {
          deviceId: "skadi-id",
          displayName: "Skadi",
          connected: false,
          lastHttpAtMs: 1_000_000 - 120_000,
        },
        {
          deviceId: "phone-id",
          displayName: "Pixel",
          connected: true,
          lastHttpAtMs: 1_000_000,
        },
      ],
    };
    expect(
      evaluateDeviceIdle({
        runningProcesses: running,
        installedUrl: OLD_URL,
        deviceName: "Skadi",
        activity: idleActivity,
      }).idle,
    ).toBe(true);

    expect(
      evaluateDeviceIdle({
        runningProcesses: running,
        installedUrl: OLD_URL,
        deviceName: "Skadi",
        activity: {
          nowMs: 1_000_000,
          devices: [
            {
              deviceId: "skadi-id",
              displayName: "Skadi",
              connected: true,
              lastHttpAtMs: null,
            },
          ],
        },
      }).idle,
    ).toBe(false);

    expect(
      evaluateDeviceIdle({
        runningProcesses: running,
        installedUrl: OLD_URL,
        deviceName: "Skadi",
        activity: {
          nowMs: 1_000_000,
          devices: [
            {
              deviceId: "skadi-id",
              displayName: "Skadi",
              connected: false,
              lastHttpAtMs: 1_000_000 - 10_000,
            },
          ],
        },
      }).idle,
    ).toBe(false);
  });

  test("matches provisioning profiles strictly by team, UDID, app ID, and local single-device scope", () => {
    const base: ParsedProfile = {
      teamIdentifiers: ["7224WQ67J8"],
      provisionedDevices: ["00008160-00062C2E34400036"],
      applicationIdentifier: "7224WQ67J8.com.heliasar.overseer",
      getTaskAllow: true,
      localProvision: true,
      expirationSec: NOW + 5 * DAY_SEC,
    };
    const target = {
      teamId: "7224WQ67J8",
      deviceId: "00008160-00062C2E34400036",
      bundleId: "com.heliasar.overseer",
    };
    expect(profileMatchesTarget(base, target)).toBe(true);
    expect(isSingleDeviceLocalProfile(base, target)).toBe(true);
    expect(
      isSingleDeviceLocalProfile(
        { ...base, provisionedDevices: [...base.provisionedDevices, "OTHER-DEVICE"] },
        target,
      ),
    ).toBe(false);
    expect(profileMatchesTarget({ ...base, getTaskAllow: false }, target)).toBe(false);
  });

  test("renders a valid LaunchAgent plist with lockf, 15-min interval, and XML escaping", () => {
    const plist = renderLaunchAgentPlist({
      bunPath: "/Users/rclair/.bun/bin/bun",
      scriptPath: "/Users/rclair/projects/overseer/scripts/ipad-updater.ts",
      stateDir: "/Users/rclair/Library/Application Support/Overseer iPad Updater",
      logPath: "/Users/rclair/Library/Logs/Overseer/ipad-updater.log",
      pathEnv: "/usr/bin:/bin",
    });
    expect(plist).toContain("<string>com.heliasar.overseer.ipad-updater</string>");
    expect(plist).toContain("<string>/usr/bin/lockf</string>");
    expect(plist).toContain("<integer>900</integer>");
    expect(plist).toContain("OVERSEER_IPAD_UPDATER_LOCKED");
    // macOS throttles Background jobs, which made every iPad release build crawl.
    expect(plist).toContain("<key>ProcessType</key>\n\t<string>Interactive</string>");
  });

  test("formats xcodebuild failure errors cleanly, scrubs secrets, and classifies signing-account notifications", () => {
    const formatted = formatXcodebuildFailure(
      65,
      [
        "/tmp/build/App.xcodeproj: error: No Accounts: Add a new account in Accounts settings. (in target 'App' from project 'App')",
        "/tmp/build/App.xcodeproj: error: No profiles for 'com.heliasar.overseer' were found: Xcode couldn't find any iOS App Development provisioning profiles matching 'com.heliasar.overseer'. (in target 'App' from project 'App')",
        "** BUILD FAILED **",
      ].join("\n"),
      "key=SECRET_IOS_ARCORE_KEY_12345678",
      ["SECRET_IOS_ARCORE_KEY_12345678"],
    );
    expect(formatted).toContain("xcodebuild failed (65):");
    expect(formatted).toContain("No Accounts: Add a new account in Accounts settings.");
    expect(formatted).toContain("No profiles for 'com.heliasar.overseer' were found");
    expect(formatted).not.toContain("SECRET_IOS_ARCORE_KEY_12345678");

    const fallback = formatXcodebuildFailure(
      65,
      "",
      "fatal failure with SECRET_IOS_ARCORE_KEY_12345678\n",
      ["SECRET_IOS_ARCORE_KEY_12345678"],
    );
    expect(fallback).toBe("xcodebuild failed (65): fatal failure with [redacted]");

    expect(isXcodeSigningAccountError(formatted)).toBe(true);
    expect(isXcodeSigningAccountError("Overseer has an active control session")).toBe(false);
    expect(
      shouldNotifyIpadFailure({
        mode: "sync",
        remainingSec: 1.5 * DAY_SEC,
        reason: formatted,
      }),
    ).toBe(true);
    expect(
      shouldNotifyIpadFailure({
        mode: "sync",
        remainingSec: 1.5 * DAY_SEC,
        reason: "Skadi unreachable on Wi-Fi",
      }),
    ).toBe(false);
    expect(
      shouldNotifyIpadFailure({
        mode: "sync",
        remainingSec: ALERT_WINDOW_SEC - 60,
        reason: "Skadi unreachable on Wi-Fi",
      }),
    ).toBe(true);
    expect(
      shouldNotifyIpadFailure({
        mode: "prepare",
        remainingSec: 60,
        reason: formatted,
      }),
    ).toBe(false);
    expect(formatIpadFailureNotification("Skadi", formatted)).toContain(
      "Xcode Settings → Accounts",
    );
  });

  test("invalidates cached candidate reuse when ARCore iOS key presence or value changes", () => {
    const keyHashA = fingerprintArcoreKey("AIzaSyTestKeyA1234567890");
    const keyHashB = fingerprintArcoreKey("AIzaSyTestKeyB1234567890");
    expect(keyHashA).toMatch(/^[0-9a-f]{64}$/);
    expect(keyHashA).not.toBe(keyHashB);
    expect(fingerprintArcoreKey(undefined)).toBeNull();
    expect(fingerprintArcoreKey("   ")).toBeNull();

    const baseExpected = {
      version: "10.27.0",
      buildNumber: 10_027_001,
      commit: COMMIT_B,
      arcoreKeyHash: keyHashA,
    };
    const legacyMeta = {
      version: "10.27.0",
      buildNumber: 10_027_001,
      commit: COMMIT_B,
    };
    expect(candidateMetadataMatches(legacyMeta, baseExpected)).toBe(false);
    expect(candidateMetadataMatches({ ...legacyMeta, arcoreKeyHash: keyHashA }, baseExpected)).toBe(
      true,
    );
    expect(candidateMetadataMatches({ ...legacyMeta, arcoreKeyHash: keyHashB }, baseExpected)).toBe(
      false,
    );
    expect(
      candidateMetadataMatches(
        { ...legacyMeta, arcoreKeyHash: keyHashA },
        { ...baseExpected, arcoreKeyHash: null },
      ),
    ).toBe(false);
    expect(candidateMetadataMatches(legacyMeta, { ...baseExpected, arcoreKeyHash: null })).toBe(
      true,
    );
  });
});

function makeDeps(overrides: Partial<SyncDeps> = {}) {
  let receipt: IpadReceipt | null = {
    version: "10.3.0",
    bundleVersion: "10003001",
    commit: COMMIT_A,
    expires: NOW + 5 * DAY_SEC,
    url: OLD_URL,
    updatedAt: NOW - DAY_SEC,
    lastVerifiedAt: NOW - 100,
  };
  let installedApp = makeInstalled("10.3.0", OLD_URL);
  const logs: string[] = [];
  let clearedAlert = false;
  let installCount = 0;

  const deps: SyncDeps = {
    nowSec: () => NOW,
    log: (msg) => logs.push(msg),
    readReceipt: async () => receipt,
    writeReceipt: async (next) => {
      receipt = next;
    },
    clearAlert: async () => {
      clearedAlert = true;
    },
    fetchStableRelease: async () => makeStable("10.4.0", COMMIT_B),
    queryInstalledApp: async () => installedApp,
    queryRunningProcesses: async () => [{ executable: `${OLD_URL}App` }],
    queryDaemonActivity: async () => ({
      nowMs: NOW * 1000,
      devices: [
        {
          deviceId: "skadi-id",
          displayName: "Skadi",
          connected: false,
          lastHttpAtMs: null,
        },
      ],
    }),
    newestCachedProfileExpiry: async () => null,
    prepareCandidate: async (plan) => ({
      appPath: "/tmp/candidate.app",
      expiresSec: NOW + 7 * DAY_SEC,
      commit: plan.targetCommit,
    }),
    verifyCandidate: async () => NOW + 7 * DAY_SEC,
    installApp: async () => {
      installCount++;
      installedApp = makeInstalled("10.4.0", NEW_URL);
      return NEW_URL;
    },
    ...overrides,
  };
  return {
    deps,
    getReceipt: () => receipt,
    getInstallCount: () => installCount,
    wasAlertCleared: () => clearedAlert,
    logs,
  };
}

async function wait(steps: Array<{ pending: boolean; stable: string | null }>) {
  let index = 0;
  const live = await waitForPublishedRelease("v10.5.0", {
    requestPending: async () => steps[index]!.pending,
    fetchStableTag: async () => {
      const { stable } = steps[index]!;
      if (!stable) throw new Error("Vesper unreachable");
      return stable;
    },
    sleep: async () => {
      index++;
    },
  });
  return { live, index };
}

/** Runs the updater loop while the publisher replaces its request during each sync. */
async function runWithRequests(initial: number | null, afterEachSync: Array<number | null>) {
  let request = initial;
  const events: string[] = [];
  const exitCode = await syncUntilNoRequest({
    pendingRequest: async () => request,
    prepare: async (id) => {
      events.push(`prepare ${id}`);
    },
    clearRequest: async () => {
      events.push(`clear ${request}`);
      request = null;
    },
    sync: async () => {
      events.push("sync");
      if (afterEachSync.length) request = afterEachSync.shift()!;
      return afterEachSync.length;
    },
  });
  return { events, exitCode };
}

test("a build request that arrives during another sync is handled before the updater exits", async () => {
  expect(await runWithRequests(null, [null])).toEqual({ events: ["sync"], exitCode: 0 });
  expect((await runWithRequests(1, [1])).events).toEqual(["prepare 1", "sync", "clear 1"]);
  expect((await runWithRequests(1, [null])).events).toEqual(["prepare 1", "sync"]);
  expect((await runWithRequests(null, [1])).events).toEqual([
    "sync",
    "prepare 1",
    "sync",
    "clear 1",
  ]);
  expect((await runWithRequests(1, [2, 2])).events).toEqual([
    "prepare 1",
    "sync",
    "prepare 2",
    "sync",
    "clear 2",
  ]);
});

describe("runIpadSync orchestration", () => {
  test("upgrades an idle backgrounded iPad to a newer Vesper release and saves verified receipt", async () => {
    const harness = makeDeps();
    const result = await runIpadSync(
      { mode: "sync", force: false, deviceName: "Skadi" },
      harness.deps,
    );
    expect(result.outcome).toBe("installed");
    expect(result.action).toBe("upgrade");
    expect(result.version).toBe("10.4.0");
    expect(harness.getInstallCount()).toBe(1);
    expect(harness.wasAlertCleared()).toBe(true);
    expect(harness.getReceipt()).toEqual(
      expect.objectContaining({
        version: "10.4.0",
        bundleVersion: "10004001",
        commit: COMMIT_B,
        url: NEW_URL,
      }),
    );
  });

  test("defers installation when Skadi has an active control session", async () => {
    const harness = makeDeps({
      queryDaemonActivity: async () => ({
        nowMs: NOW * 1000,
        devices: [
          {
            deviceId: "skadi-id",
            displayName: "Skadi",
            connected: true,
            lastHttpAtMs: NOW * 1000,
          },
        ],
      }),
    });
    await expect(
      runIpadSync({ mode: "sync", force: false, deviceName: "Skadi" }, harness.deps),
    ).rejects.toThrow("active control session");
    expect(harness.getInstallCount()).toBe(0);
  });

  test("aborts before install if installed app changed while building", async () => {
    let queryCount = 0;
    const harness = makeDeps({
      queryInstalledApp: async () => {
        queryCount++;
        return queryCount === 1
          ? makeInstalled("10.3.0", OLD_URL)
          : makeInstalled("10.3.0", NEW_URL);
      },
    });
    await expect(
      runIpadSync({ mode: "sync", force: false, deviceName: "Skadi" }, harness.deps),
    ).rejects.toThrow("changed during build");
    expect(harness.getInstallCount()).toBe(0);
  });

  test("fails verification if post-install container URL does not update", async () => {
    const harness = makeDeps({
      installApp: async () => OLD_URL,
    });
    await expect(
      runIpadSync({ mode: "sync", force: false, deviceName: "Skadi" }, harness.deps),
    ).rejects.toThrow("Could not verify installed app");
  });

  test("prepare mode builds and verifies without touching running processes or installing", async () => {
    const harness = makeDeps();
    const result = await runIpadSync(
      { mode: "prepare", force: false, deviceName: "Skadi" },
      harness.deps,
    );
    expect(result.outcome).toBe("prepared");
    expect(harness.getInstallCount()).toBe(0);
  });

  test("resolves a locally tagged main release commit ahead of origin/main and rejects side-branch tags", async () => {
    const repo = await mkdtemp(join(tmpdir(), "overseer-ipad-git-"));
    try {
      await $`git -C ${repo} init -b main`.quiet();
      await $`git -C ${repo} config user.email test@example.com`.quiet();
      await $`git -C ${repo} config user.name Test`.quiet();
      await writeFile(join(repo, "file.txt"), "base\n");
      await $`git -C ${repo} add file.txt && git -C ${repo} commit -m base`.quiet();
      const baseSha = (await $`git -C ${repo} rev-parse HEAD`.quiet()).text().trim();
      await $`git -C ${repo} update-ref refs/remotes/origin/main ${baseSha}`.quiet();

      await writeFile(join(repo, "file.txt"), "release\n");
      await $`git -C ${repo} commit -am release`.quiet();
      const releaseSha = (await $`git -C ${repo} rev-parse HEAD`.quiet()).text().trim();
      await $`git -C ${repo} tag v10.5.0 ${releaseSha}`.quiet();
      expect(await resolveGitCommitForTarget(repo, "v10.5.0", releaseSha)).toBe(releaseSha);

      await $`git -C ${repo} checkout -b side ${baseSha}`.quiet();
      await writeFile(join(repo, "file.txt"), "side\n");
      await $`git -C ${repo} commit -am side`.quiet();
      const sideSha = (await $`git -C ${repo} rev-parse HEAD`.quiet()).text().trim();
      await $`git -C ${repo} tag v10.5.1 ${sideSha}`.quiet();
      await expect(resolveGitCommitForTarget(repo, "v10.5.1", sideSha)).rejects.toThrow(
        "not an ancestor of origin/main or main",
      );
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("reuses the build folder without carrying anything over from the last release", async () => {
    const root = await mkdtemp(join(tmpdir(), "overseer-ipad-workspace-"));
    const repo = join(root, "repo");
    const workspace = join(root, "workspace");
    const commitAll = async (message: string) => {
      await $`git -C ${repo} add -A`.quiet();
      await $`git -C ${repo} commit -m ${message}`.quiet();
      return (await $`git -C ${repo} rev-parse HEAD`.quiet()).text().trim();
    };
    try {
      await $`git init -b main ${repo}`.quiet();
      await $`git -C ${repo} config user.email test@example.com`.quiet();
      await $`git -C ${repo} config user.name Test`.quiet();
      await writeFile(join(repo, ".gitignore"), "node_modules\ndist\n");
      await writeFile(join(repo, "same.txt"), "same\n");
      await writeFile(join(repo, "removed.txt"), "old\n");
      const first = await commitAll("first");
      await syncBuildWorkspace(repo, workspace, first);
      const sameBefore = await stat(join(workspace, "same.txt"));

      for (const path of ["node_modules/pkg", "app/node_modules/pkg", "dist"]) {
        await mkdir(join(workspace, path), { recursive: true });
        await writeFile(join(workspace, path, "file"), "built\n");
      }
      await writeFile(join(workspace, ".gitignore"), "edited\n");
      await rm(join(repo, "removed.txt"));
      await writeFile(join(repo, "added.txt"), "new\n");
      await syncBuildWorkspace(repo, workspace, await commitAll("second"));

      expect((await readdir(workspace)).toSorted()).toEqual(
        [".git", ".gitignore", "added.txt", "app", "node_modules", "same.txt"].toSorted(),
      );
      expect(await Bun.file(join(workspace, "app/node_modules/pkg/file")).exists()).toBe(true);
      expect(await readFile(join(workspace, ".gitignore"), "utf8")).toBe("node_modules\ndist\n");
      expect((await stat(join(workspace, "same.txt"))).mtimeMs).toBe(sameBefore.mtimeMs);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("waits for the release to go live and stops if the publisher gives up", async () => {
    expect(
      await wait([
        { pending: true, stable: "v10.4.0" },
        { pending: true, stable: null },
        { pending: true, stable: "v10.5.0" },
      ]),
    ).toEqual({ live: true, index: 2 });
    // The release can go live between the two checks.
    expect(await wait([{ pending: false, stable: "v10.5.0" }])).toEqual({ live: true, index: 0 });
    expect(
      await wait([
        { pending: true, stable: "v10.4.0" },
        { pending: false, stable: "v10.4.0" },
      ]),
    ).toEqual({ live: false, index: 1 });
  });
});
