import { afterEach, describe, expect, test } from "bun:test";
import type { DeviceHealthReport } from "../packages/protocol/src/phone-inbox.ts";
import { $ } from "bun";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  candidateMetadataMatches,
  canSkipDevicePoll,
  compareSemver,
  computeIosBuildNumber,
  DAY_SEC,
  decideIpadSyncAction,
  devicectlResult,
  evaluateDeviceIdle,
  fingerprintArcoreKey,
  formatXcodebuildFailure,
  isSingleDeviceLocalProfile,
  isXcodeSigningAccountError,
  keepsBuildCache,
  MIN_NEW_LIFE_SEC,
  parseStableReleaseRecord,
  profileMatchesTarget,
  renderLaunchAgentPlist,
  renewalAlerts,
  reportToDaemon,
  RENEW_WINDOW_SEC,
  resolveGitCommitForTarget,
  runIpadSync,
  syncAndAlert,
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

  test("formats xcodebuild failure errors cleanly, scrubs secrets, and knows a lost account", () => {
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
  });

  test.each([
    "No Accounts: Add a new account in Accounts settings.",
    "Your session has expired. Please log in.",
    'No signing certificate "iOS Development" found',
  ])("keeps the build folder after signing trouble: %s", (said) => {
    expect(keepsBuildCache(`xcodebuild failed (65): ${said}`)).toBe(true);
    expect(keepsBuildCache("xcodebuild failed (65): Command CompileSwift failed")).toBe(false);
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
    settleAlerts: async () => {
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

/** Only the form is the updater's. Nothing may depend on what devicectl itself says. */
const unreachable = (said = "whatever devicectl printed") =>
  new Error(`devicectl info apps failed (1): ${said}`);
/** What xcodebuild printed on the release Mac when Xcode had no Apple account any more. */
const noAccount = () =>
  new Error(
    formatXcodebuildFailure(
      65,
      "/tmp/build/App.xcodeproj: error: No Accounts: Add a new account in Accounts settings. (in target 'App' from project 'App')\n** BUILD FAILED **",
      "",
    ),
  );
const temporary: string[] = [];
const temporaryDirectory = async (name: string) => {
  const directory = await mkdtemp(join(tmpdir(), name));
  temporary.push(directory);
  return directory;
};
afterEach(async () => {
  for (const directory of temporary.splice(0))
    await rm(directory, { recursive: true, force: true });
});

/** The updater with a build about to expire, and a daemon that takes its reports. */
async function updater(daysLeft: number, stateFile = "warning") {
  const directory = await temporaryDirectory("overseer-ipad-alerts-");
  const statePath = join(directory, stateFile);
  const world = {
    now: NOW,
    build: undefined as Error | undefined,
    device: undefined as Error | undefined,
    isDaemonDown: false,
    /** The daemon saves a report, and its answer comes too late. */
    isDaemonLate: false,
    /** Only what takes a report back fails to get through. */
    isTakeBackLost: false,
    install: undefined as Error | undefined,
    /** Overseer is open on the iPad, in a call. */
    isInUse: false,
    /** The app was renewed without the updater, which finds the newer profile. */
    renewedByHand: false,
  };
  const reports: DeviceHealthReport[] = [];
  const banners: string[] = [];
  /** What happened, in the order it happened. */
  const events: string[] = [];
  const expires = NOW + daysLeft * DAY_SEC;
  let app = makeInstalled("10.3.0", OLD_URL);
  let built = app.bundleVersion;
  let builtVersion = app.version;
  const { deps, logs } = makeDeps({
    nowSec: () => world.now,
    fetchStableRelease: async () => makeStable("10.3.0", COMMIT_A),
    queryInstalledApp: async () => {
      if (world.device) throw world.device;
      return world.renewedByHand ? { ...app, url: NEW_URL } : app;
    },
    newestCachedProfileExpiry: async () => (world.renewedByHand ? world.now + 7 * DAY_SEC : null),
    queryRunningProcesses: async () => (world.isInUse ? [{ executable: `${app.url}App` }] : []),
    queryDaemonActivity: async () => ({
      nowMs: world.now * 1000,
      devices: [
        { deviceId: "skadi-id", displayName: "Skadi", connected: true, lastHttpAtMs: null },
      ],
    }),
    prepareCandidate: async (plan) => {
      if (world.build) throw world.build;
      built = String(plan.targetBuildNumber);
      builtVersion = plan.targetVersion;
      return {
        appPath: "/tmp/candidate.app",
        expiresSec: world.now + 7 * DAY_SEC,
        commit: plan.targetCommit,
      };
    },
    verifyCandidate: async () => world.now + 7 * DAY_SEC,
    installApp: async () => {
      if (world.install) throw world.install;
      events.push("installed");
      app = { ...app, version: builtVersion, bundleVersion: built, url: NEW_URL };
      return NEW_URL;
    },
  });
  await deps.writeReceipt({ ...(await deps.readReceipt())!, expires });
  const alerts = renewalAlerts({
    statePath,
    deviceName: "Skadi",
    nowSec: () => world.now,
    log: (message) => logs.push(message),
    report: async (report) => {
      if (world.isDaemonDown || (world.isTakeBackLost && !report.alert))
        throw new Error("The daemon did not answer");
      reports.push(report);
      events.push(report.alert ? "reported" : "taken back");
      if (world.isDaemonLate) throw new Error("The operation timed out");
    },
    banner: async (text) => void banners.push(text),
  });
  deps.settleAlerts = alerts.settle;
  /** Every run of the updater, 15 minutes apart. */
  const attempts = async (count = 1) => {
    for (let attempt = 0; attempt < count; attempt++) {
      world.now += 15 * 60;
      await syncAndAlert({ mode: "sync", force: false, deviceName: "Skadi" }, deps, alerts);
    }
  };
  return { world, reports, banners, events, attempts, expires, deps, statePath, logs };
}

/** The reports as the inbox has them: a key that is there already adds nothing. */
const inbox = (reports: DeviceHealthReport[]) => {
  const items = new Map<string, string>();
  for (const { key, alert } of reports) {
    if (!alert) items.delete(key);
    else if (!items.has(key)) items.set(key, alert.summary);
  }
  return [...items.keys()].map((key) => key.split(":")[1]!);
};
const told = (reports: DeviceHealthReport[]) =>
  reports.map(({ key, alert }) => `${alert ? "told" : "taken back"} ${key.split(":")[1]}`);

const expired = () => new Error("xcodebuild failed (65): Your session has expired.");

describe("telling the owner that the app cannot be renewed", () => {
  test("a lost Apple account is told once, with what to do and when the app expires", async () => {
    const { world, reports, attempts, expires } = await updater(1.9);
    world.build = noAccount();
    await attempts(8);

    expect(reports).toHaveLength(1);
    const { key, alert } = reports[0]!;
    expect(key).toBe(`ipad-renewal:account:${expires}`);
    expect(alert!.title).toBe("Overseer on Skadi cannot be renewed");
    expect(alert!.summary).toContain("Settings → Accounts");
    expect(alert!.summary).toContain("No Accounts: Add a new account in Accounts settings.");
    expect(alert!.summary).toContain(
      new Date(expires * 1000).toLocaleString("en-GB", { dateStyle: "full", timeStyle: "short" }),
    );
    expect(Date.parse(alert!.expiresAt)).toBeGreaterThan(expires * 1000);
  });

  test("it is told as soon as a build finds it, however long the app has left", async () => {
    const { world, reports, attempts, deps, expires } = await updater(6);
    deps.fetchStableRelease = async () => makeStable("10.4.0", COMMIT_B);
    world.build = noAccount();
    await attempts();
    expect(reports.map(({ key }) => key)).toEqual([`ipad-renewal:account:${expires}`]);
  });

  test("renewal that works again takes the alert back, and a new problem is told again", async () => {
    const { world, reports, attempts } = await updater(1.9);
    world.build = noAccount();
    await attempts(2);
    world.build = undefined;
    await attempts(3);
    expect(told(reports)).toEqual(["told account", "taken back account"]);

    // The next signature is about to expire, and the account is gone again.
    world.now += 6 * DAY_SEC;
    world.build = noAccount();
    await attempts(3);
    expect(reports.slice(2).map(({ alert }) => !!alert)).toEqual([true]);
  });

  test("an app renewed without the updater takes the alert back", async () => {
    const { world, reports, attempts } = await updater(1.9);
    world.build = noAccount();
    await attempts();
    world.renewedByHand = true;
    await attempts(2);
    expect(reports.map(({ alert }) => !!alert)).toEqual([true, false]);
  });

  test("an iPad that stays away is told once less than a day is left", async () => {
    const { world, reports, attempts, expires } = await updater(1.5);
    // Only a build says anything about the Apple account, whatever these words look like.
    world.device = unreachable("authentication failed");
    await attempts(8);
    expect(reports).toEqual([]);

    world.now += DAY_SEC;
    await attempts(8);
    expect(told(reports)).toEqual(["told device"]);
    const { summary } = reports[0]!.alert!;
    expect(summary).toContain("switched on and on the home Wi-Fi near Svartal");
    expect(summary).toContain("connect it to Svartal with a cable");
    expect(summary).toContain("devicectl info apps failed (1): authentication failed");
    expect(summary).toContain(
      new Date(expires * 1000).toLocaleString("en-GB", { dateStyle: "full", timeStyle: "short" }),
    );

    world.device = undefined;
    await attempts(2);
    expect(told(reports)).toEqual(["told device", "taken back device"]);
  });

  test("an iPad that stays in use is told the same way, until the build is installed", async () => {
    const { world, reports, attempts } = await updater(1.5);
    world.isInUse = true;
    await attempts(8);
    expect(reports).toEqual([]);

    // The build is signed at every run. That alone does not get it onto the iPad.
    world.now += DAY_SEC;
    await attempts(8);
    expect(told(reports)).toEqual(["told busy"]);
    expect(reports[0]!.alert!.summary).toContain("Close Overseer on Skadi");

    world.isInUse = false;
    await attempts(2);
    expect(told(reports)).toEqual(["told busy", "taken back busy"]);
  });

  test("a new reason is told as a new problem", async () => {
    const { world, reports, attempts } = await updater(0.5);
    world.device = unreachable();
    await attempts(3);
    world.device = undefined;
    world.build = noAccount();
    await attempts(3);
    // The account is back, and now the iPad is in use.
    world.build = undefined;
    world.isInUse = true;
    await attempts(3);
    expect(told(reports)).toEqual([
      "told device",
      "told account-last-day",
      "taken back account-last-day",
      "told busy",
    ]);

    world.isInUse = false;
    await attempts(2);
    expect(told(reports).slice(4).toSorted()).toEqual(["taken back busy", "taken back device"]);
  });

  test("another build failure that passes is told only once less than a day is left", async () => {
    const { world, reports, attempts } = await updater(1.5);
    world.build = new Error("xcodebuild failed (65): Command CompileSwift failed");
    await attempts(4);
    expect(reports).toEqual([]);

    world.now += DAY_SEC;
    await attempts(4);
    expect(told(reports)).toEqual(["told build-last-day"]);
    expect(reports[0]!.alert!.summary).toContain("Command CompileSwift failed");
  });

  test("until the daemon takes a report, the Mac shows a banner as before", async () => {
    const { world, reports, banners, attempts } = await updater(1.9);
    world.build = noAccount();
    world.isDaemonDown = true;
    await attempts(8);
    expect(banners).toHaveLength(1);
    expect(banners[0]).toContain("Settings → Accounts");

    world.now += 6 * 3600;
    await attempts(3);
    expect(banners).toHaveLength(2);

    world.isDaemonDown = false;
    await attempts(3);
    world.now += 6 * 3600;
    await attempts(3);
    expect(banners).toHaveLength(2);
    expect(reports).toHaveLength(1);
  });

  test("a report that was saved but answered late is taken back with the rest", async () => {
    const { world, reports, attempts } = await updater(1.9);
    world.build = noAccount();
    world.isDaemonLate = true;
    await attempts();
    world.isDaemonLate = false;
    world.build = undefined;
    await attempts(2);
    expect(inbox(reports)).toEqual([]);

    // The next loss is about another signature, so it is a new item with its own date.
    world.now += 6 * DAY_SEC;
    world.build = noAccount();
    await attempts(2);
    const keys = reports.filter(({ alert }) => alert).map(({ key }) => key);
    expect(new Set(keys).size).toBe(2);
    expect(inbox(reports)).toEqual(["account-last-day"]);
  });

  test("a problem that returns after a take-back that was lost is news again", async () => {
    const { world, reports, banners, attempts, deps } = await updater(1.9);
    // The build is signed and waits for the iPad, so the signature in force stays the same.
    deps.fetchStableRelease = async () => makeStable("10.4.0", COMMIT_B);
    world.isInUse = true;
    world.build = noAccount();
    await attempts();
    world.isTakeBackLost = true;
    world.build = undefined;
    await attempts();

    // Sent over the old item, it would keep what the owner did with that one.
    world.build = noAccount();
    await attempts(3);
    expect(told(reports)).toEqual(["told account"]);
    expect(banners).toHaveLength(1);

    world.isTakeBackLost = false;
    await attempts(2);
    expect(told(reports)).toEqual(["told account", "taken back account", "told account"]);
  });

  test("a take-back that was lost is tried again at the next run", async () => {
    const { world, reports, attempts } = await updater(1.9);
    world.build = noAccount();
    await attempts();
    world.build = undefined;
    world.isTakeBackLost = true;
    await attempts();
    world.isTakeBackLost = false;
    await attempts();
    expect(told(reports)).toEqual(["told account", "taken back account"]);
  });

  test("an upgrade that is signed for less long still takes the alert back", async () => {
    const { world, reports, attempts, deps } = await updater(6);
    deps.fetchStableRelease = async () => makeStable("10.4.0", COMMIT_B);
    world.build = noAccount();
    await attempts();
    world.build = undefined;
    deps.verifyCandidate = async () => world.now + 4 * DAY_SEC;
    await attempts(2);
    expect(told(reports)).toEqual(["told account", "taken back account"]);
  });

  test("without word of the latest release an early alert stays", async () => {
    const { world, reports, attempts, deps } = await updater(6);
    deps.fetchStableRelease = async () => makeStable("10.4.0", COMMIT_B);
    world.build = noAccount();
    await attempts();
    deps.fetchStableRelease = async () => {
      throw new Error("Vesper did not answer");
    };
    await attempts(3);
    expect(told(reports)).toEqual(["told account"]);
  });

  test("a build that keeps failing while renewal is due is told before the last day", async () => {
    const { world, reports, attempts } = await updater(1.9);
    world.build = expired();
    await attempts(24);
    expect(reports).toEqual([]);
    await attempts();
    expect(told(reports)).toEqual(["told build"]);
    expect(reports[0]!.alert!.summary).toContain("the cause is not known");
    expect(reports[0]!.alert!.summary).toContain("Your session has expired.");

    world.now += DAY_SEC;
    await attempts(4);
    expect(told(reports)).toEqual(["told build", "told build-last-day"]);
    world.build = undefined;
    await attempts();
    expect(told(reports).slice(2).toSorted()).toEqual([
      "taken back build",
      "taken back build-last-day",
    ]);
  });

  test("a build that works in between has to fail for hours again", async () => {
    const { world, reports, attempts, deps } = await updater(1.9);
    deps.fetchStableRelease = async () => makeStable("10.4.0", COMMIT_B);
    world.isInUse = true;
    world.build = expired();
    await attempts(20);
    world.build = undefined;
    await attempts();
    world.build = expired();
    await attempts(20);
    expect(reports).toEqual([]);
  });

  test("a build alert is over once a build is signed, and the next failure starts over", async () => {
    const { world, reports, banners, attempts, deps } = await updater(1.9);
    deps.fetchStableRelease = async () => makeStable("10.4.0", COMMIT_B);
    world.isInUse = true;
    world.build = expired();
    await attempts(25);
    world.isTakeBackLost = true;
    world.build = undefined;
    await attempts();
    // One failure after a build that worked is not yet worth a word.
    world.build = expired();
    await attempts();
    expect(banners).toEqual([]);

    world.isTakeBackLost = false;
    await attempts();
    expect(told(reports)).toEqual(["told build", "taken back build"]);
  });

  test("a failing upgrade is not told while there are days left", async () => {
    const { world, reports, attempts, deps } = await updater(6);
    deps.fetchStableRelease = async () => makeStable("10.4.0", COMMIT_B);
    world.build = expired();
    await attempts(40);
    expect(reports).toEqual([]);
  });

  test("an early word on the account is followed by one reminder on the last day", async () => {
    const { world, reports, attempts, deps } = await updater(6);
    deps.fetchStableRelease = async () => makeStable("10.4.0", COMMIT_B);
    world.build = noAccount();
    await attempts(4);
    world.now += 5.5 * DAY_SEC;
    await attempts(8);
    expect(told(reports)).toEqual(["told account", "told account-last-day"]);
  });

  test.each([
    "fatal: authentication failed for a package repository",
    'error: No signing certificate "iOS Development" found',
  ])("a lost account is not claimed for: %s", async (said) => {
    const { world, reports, attempts } = await updater(1.9);
    world.build = new Error(`xcodebuild failed (65): ${said}`);
    await attempts(4);
    expect(reports).toEqual([]);

    world.now += DAY_SEC;
    await attempts(2);
    expect(told(reports)).toEqual(["told build-last-day"]);
    expect(reports[0]!.alert!.summary).toContain("the cause is not known");
    expect(reports[0]!.alert!.summary).toContain(said);
  });

  test("an app that is only known to be running is not said to be in use", async () => {
    const { world, reports, attempts, deps } = await updater(0.5);
    world.isInUse = true;
    deps.queryDaemonActivity = async () => null;
    await attempts();
    const { summary } = reports[0]!.alert!;
    expect(summary).toContain("because Overseer is running on Skadi.");
    expect(summary).toContain("daemon activity unavailable");
    expect(summary).not.toContain("is in use");
  });

  test("an install that fails is not an iPad that cannot be reached", async () => {
    const { world, reports, attempts } = await updater(0.5);
    world.device = unreachable();
    await attempts(2);
    world.device = undefined;
    world.install = new Error("devicectl install app failed (1): whatever it printed");
    await attempts(2);
    expect(told(reports)).toEqual(["told device", "told install"]);
    expect(reports[1]!.alert!.summary).toContain("Svartal reached Skadi but could not install");
    expect(reports[1]!.alert!.summary).toContain("whatever it printed");
  });

  test("alerts are taken back after the install, so the daemon cannot hold it up", async () => {
    const { world, events, attempts } = await updater(1.9);
    world.build = noAccount();
    await attempts();
    world.build = undefined;
    await attempts();
    expect(events).toEqual(["reported", "installed", "taken back"]);
  });

  test("a state file that cannot be written does not stop the renewal", async () => {
    // Nothing can be saved in a folder that is not there.
    const { world, reports, events, attempts, logs } = await updater(0.5, "missing/warning");
    world.isInUse = true;
    await attempts();
    expect(told(reports)).toEqual(["told busy"]);
    expect(logs.join("\n")).toContain("Could not save what the owner was told");
    world.isInUse = false;
    await attempts();
    expect(events).toContain("installed");
  });

  test("a state file that turns read-only does not stop the renewal", async () => {
    const { world, events, attempts, statePath } = await updater(0.5);
    world.isInUse = true;
    await attempts();
    await chmod(statePath, 0o400);
    world.isInUse = false;
    // The take-back fails, so what was told has to be saved again.
    world.isDaemonDown = true;
    await attempts();
    expect(events).toContain("installed");
  });

  test("two problems that take turns do not take turns at the banner", async () => {
    const { world, banners, attempts } = await updater(0.5);
    world.isDaemonDown = true;
    for (let round = 0; round < 4; round++) {
      world.isInUse = true;
      world.device = undefined;
      await attempts();
      world.device = unreachable();
      await attempts();
    }
    expect(banners).toHaveLength(2);
  });

  test("a signature that succeeds does not bring the banner back at every run", async () => {
    const { world, banners, attempts } = await updater(0.5);
    world.isInUse = true;
    world.isDaemonDown = true;
    await attempts(8);
    expect(banners).toHaveLength(1);
  });
});

test("a report goes to the daemon on this Mac, and only its yes counts as told", async () => {
  const home = await temporaryDirectory("overseer-ipad-report-");
  await mkdir(join(home, ".overseer"));
  const seen: unknown[] = [];
  let status = 200;
  using daemon = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      seen.push([pathname, request.headers.get("authorization"), await request.json()]);
      return new Response("{}", { status });
    },
  });
  const url = `http://127.0.0.1:${daemon.port}`;
  const report = { key: "ipad-renewal:account", alert: null };
  await expect(reportToDaemon(url, report, home)).rejects.toThrow("No control token");

  await writeFile(join(home, ".overseer", "control-token"), "test-token\n");
  await reportToDaemon(url, report, home);
  expect(seen).toEqual([["/v1/phone-inbox/device-health", "Bearer test-token", report]]);
  status = 404;
  await expect(reportToDaemon(url, report, home)).rejects.toThrow("404");
});

test("a devicectl result is read from its own file, whatever else is printed", async () => {
  const directory = await temporaryDirectory("overseer-devicectl-test-");
  const tool = join(directory, "devicectl.ts");
  await writeFile(
    tool,
    `const args = Bun.argv.slice(2);
    console.log("Installing: 40% complete");
    if (args[0] === "fail") {
      console.error("The device is locked");
      process.exit(1);
    }
    if (args[0] === "wait") process.exit(0);
    const path = args[args.indexOf("--json-output") + 1]!;
    await Bun.write(path, JSON.stringify({ result: { path, args: args.slice(0, 2) } }));`,
  );
  const command = [process.execPath, tool];

  const result = await devicectlResult<{ path: string; args: string[] }>(
    ["install", "app"],
    60,
    command,
  );
  expect(result.args).toEqual(["install", "app"]);
  await expect(stat(result.path)).rejects.toThrow("ENOENT");

  await expect(devicectlResult(["fail"], 60, command)).rejects.toThrow(
    "devicectl fail failed (1): The device is locked\nInstalling: 40% complete",
  );
  await expect(devicectlResult(["wait"], 60, command)).rejects.toThrow(
    "devicectl wait gave no result: Installing: 40% complete",
  );
});
