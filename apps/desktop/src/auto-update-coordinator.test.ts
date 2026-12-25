import { describe, expect, test } from "bun:test";
import {
  createAutoUpdateCoordinator,
  formatAppVersionLabel,
  isDaemonActivityIdle,
  isValidDesktopIdleSnapshot,
} from "./auto-update-coordinator.ts";

function createFakeClock(startMs = 1_000_000) {
  let currentMs = startMs;
  let nextId = 1;
  const timers = new Map<number, { fireAt: number; fn: () => void }>();

  const setTimer = (fn: () => void, ms: number) => {
    const id = nextId++;
    timers.set(id, { fireAt: currentMs + ms, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimer = (handle: ReturnType<typeof setTimeout>) => {
    timers.delete(handle as unknown as number);
  };

  const advance = async (ms: number) => {
    const target = currentMs + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestAt = Infinity;
      for (const [id, entry] of timers) {
        if (entry.fireAt <= target && entry.fireAt < earliestAt) {
          earliestAt = entry.fireAt;
          earliestId = id;
        }
      }
      if (earliestId === undefined) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      currentMs = entry.fireAt;
      entry.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    currentMs = target;
  };

  return {
    now: () => currentMs,
    setTimer,
    clearTimer,
    advance,
    pendingCount: () => timers.size,
  };
}

describe("formatAppVersionLabel", () => {
  test("formats semver, v-prefixed, and dev labels consistently", () => {
    expect(formatAppVersionLabel("10.25.0")).toBe("v10.25.0");
    expect(formatAppVersionLabel("v10.25.0")).toBe("v10.25.0");
    expect(formatAppVersionLabel(" V10.25.1 ")).toBe("v10.25.1");
    expect(formatAppVersionLabel("development")).toBe("dev");
    expect(formatAppVersionLabel("dev")).toBe("dev");
    expect(formatAppVersionLabel("")).toBeNull();
    expect(formatAppVersionLabel(undefined)).toBeNull();
  });
});

describe("isDaemonActivityIdle", () => {
  test("returns true only when no phone call is active and no mobile device is connected or recently active", () => {
    const nowMs = 1_700_000_000_000;
    expect(
      isDaemonActivityIdle(
        { active: false },
        {
          nowMs,
          losesWork: false,
          devices: [
            { deviceId: "d1", connected: false, lastHttpAtMs: nowMs - 120_000 },
            { deviceId: "d2", connected: false, lastHttpAtMs: null },
          ],
        },
      ),
    ).toBe(true);
  });

  test("returns false during active phone calls, connected devices, recent HTTP activity, or malformed responses", () => {
    const nowMs = 1_700_000_000_000;
    expect(isDaemonActivityIdle({ active: true }, { nowMs, losesWork: false, devices: [] })).toBe(
      false,
    );
    expect(
      isDaemonActivityIdle(
        { active: false },
        {
          nowMs,
          losesWork: false,
          devices: [{ deviceId: "d1", connected: true, lastHttpAtMs: null }],
        },
      ),
    ).toBe(false);
    expect(
      isDaemonActivityIdle(
        { active: false },
        {
          nowMs,
          losesWork: false,
          devices: [{ deviceId: "d1", connected: false, lastHttpAtMs: nowMs - 15_000 }],
        },
      ),
    ).toBe(false);
    expect(isDaemonActivityIdle(null, { nowMs, losesWork: false, devices: [] })).toBe(false);
    expect(isDaemonActivityIdle({ active: false }, null)).toBe(false);
    expect(isDaemonActivityIdle({}, { nowMs, losesWork: false, devices: [] })).toBe(false);
  });

  test("returns false while the daemon would lose work of any device, or does not say", () => {
    const body = { nowMs: 1_700_000_000_000, devices: [] };
    expect(isDaemonActivityIdle({ active: false }, { ...body, losesWork: false })).toBe(true);
    expect(isDaemonActivityIdle({ active: false }, { ...body, losesWork: true })).toBe(false);
    expect(isDaemonActivityIdle({ active: false }, body)).toBe(false);
  });
});

describe("isValidDesktopIdleSnapshot", () => {
  test("validates IPC idle snapshot payloads", () => {
    expect(isValidDesktopIdleSnapshot({ idle: true, panelOpen: false })).toBe(true);
    expect(
      isValidDesktopIdleSnapshot({ idle: false, panelOpen: true, busyReason: "voice-call" }),
    ).toBe(true);
    expect(isValidDesktopIdleSnapshot({ idle: "yes", panelOpen: false })).toBe(false);
    expect(isValidDesktopIdleSnapshot(null)).toBe(false);
  });
});

describe("createAutoUpdateCoordinator", () => {
  test("auto-installs quickly when hidden and idle, and waits longer when visible and idle", async () => {
    const clock = createFakeClock();
    let installs = 0;
    const coordinator = createAutoUpdateCoordinator({
      checkForUpdates: () => {},
      installUpdate: () => {
        installs += 1;
      },
      hiddenIdleDelayMs: 10_000,
      visibleIdleDelayMs: 30_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      log: () => {},
    });

    // Fail-closed until renderer reports idle.
    coordinator.setUpdateState("ready");
    await clock.advance(60_000);
    expect(installs).toBe(0);

    // Visible + idle waits 30s (does not fire at 20s).
    coordinator.setRendererIdle({ idle: true, panelOpen: false });
    await clock.advance(20_000);
    expect(installs).toBe(0);

    // User interacts at 20s -> resets visible 30s grace timer.
    coordinator.noteUserActivity();
    await clock.advance(20_000);
    expect(installs).toBe(0);

    // Hiding the window shortens remaining wait to 10s (already idle 20s >= 10s -> fires immediately).
    coordinator.setWindowHidden(true);
    await clock.advance(10);
    expect(installs).toBe(1);
    coordinator.dispose();
  });

  test("never restarts while busy or while a settings drawer is open in a visible window", async () => {
    const clock = createFakeClock();
    let installs = 0;
    const coordinator = createAutoUpdateCoordinator({
      checkForUpdates: () => {},
      installUpdate: () => {
        installs += 1;
      },
      hiddenIdleDelayMs: 10_000,
      visibleIdleDelayMs: 30_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      log: () => {},
    });

    coordinator.setUpdateState("ready");
    coordinator.setRendererIdle({ idle: false, panelOpen: false, busyReason: "voice-call" });
    await clock.advance(60_000);
    expect(installs).toBe(0);

    // Voice call ends, but Settings panel is open while visible -> stays deferred.
    coordinator.setRendererIdle({ idle: true, panelOpen: true });
    await clock.advance(60_000);
    expect(installs).toBe(0);

    // Closing the panel starts the 30s visible idle countdown.
    coordinator.setRendererIdle({ idle: true, panelOpen: false });
    await clock.advance(29_999);
    expect(installs).toBe(0);
    await clock.advance(1);
    expect(installs).toBe(1);
    coordinator.dispose();
  });

  test("defers when bundled daemon is busy and aborts if user becomes busy during daemon check", async () => {
    const clock = createFakeClock();
    let installs = 0;
    let daemonIdle = false;
    let resolvePendingCheck: ((idle: boolean) => void) | undefined;
    let daemonCalls = 0;
    const coordinator = createAutoUpdateCoordinator({
      checkForUpdates: () => {},
      installUpdate: () => {
        installs += 1;
      },
      isDaemonIdle: () => {
        daemonCalls += 1;
        if (daemonCalls === 2) {
          return new Promise<boolean>((resolve) => {
            resolvePendingCheck = resolve;
          });
        }
        return Promise.resolve(daemonIdle);
      },
      hiddenIdleDelayMs: 10_000,
      daemonBusyRetryMs: 30_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      log: () => {},
    });

    coordinator.setWindowHidden(true);
    coordinator.setUpdateState("ready");
    coordinator.setRendererIdle({ idle: true, panelOpen: false });

    // First attempt at 10s sees daemon busy -> defers 30s.
    await clock.advance(10_000);
    expect(daemonCalls).toBe(1);
    expect(installs).toBe(0);

    // Second attempt at +30s starts async daemon check, and user starts a call mid-flight.
    await clock.advance(30_000);
    expect(daemonCalls).toBe(2);
    coordinator.setRendererIdle({ idle: false, panelOpen: false, busyReason: "voice-call" });
    resolvePendingCheck?.(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(installs).toBe(0);

    // User finishes call and daemon is now idle -> installs cleanly after 10s hidden grace.
    daemonIdle = true;
    coordinator.setRendererIdle({ idle: true, panelOpen: false });
    await clock.advance(10_000);
    expect(installs).toBe(1);
    coordinator.dispose();
  });

  test("reschedules cleanly when user activity or busy->idle occurs during an in-flight daemon check", async () => {
    const clock = createFakeClock();
    let installs = 0;
    let daemonCalls = 0;
    const pendingChecks: Array<(idle: boolean) => void> = [];
    const coordinator = createAutoUpdateCoordinator({
      checkForUpdates: () => {},
      installUpdate: () => {
        installs += 1;
      },
      isDaemonIdle: () => {
        daemonCalls += 1;
        return new Promise<boolean>((resolve) => {
          pendingChecks.push(resolve);
        });
      },
      hiddenIdleDelayMs: 10_000,
      visibleIdleDelayMs: 30_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      log: () => {},
    });

    coordinator.setUpdateState("ready");
    coordinator.setRendererIdle({ idle: true, panelOpen: false });

    // Visible idle reaches 30s -> starts daemon check #1.
    await clock.advance(30_000);
    expect(daemonCalls).toBe(1);

    // User interacts 2s into the daemon check -> invalidates check #1 and resets 30s grace.
    await clock.advance(2_000);
    coordinator.noteUserActivity();
    pendingChecks.shift()?.(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(installs).toBe(0);

    // Must not stall: full 30s after user activity starts daemon check #2.
    await clock.advance(29_999);
    expect(daemonCalls).toBe(1);
    await clock.advance(1);
    expect(daemonCalls).toBe(2);

    // During check #2, renderer flaps busy -> idle quickly.
    coordinator.setRendererIdle({ idle: false, panelOpen: false, busyReason: "composer-draft" });
    await clock.advance(1_000);
    coordinator.setRendererIdle({ idle: true, panelOpen: false });
    pendingChecks.shift()?.(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(installs).toBe(0);

    // Must reschedule for the remaining 30s from the new idle timestamp and install on check #3.
    await clock.advance(29_999);
    expect(daemonCalls).toBe(2);
    await clock.advance(1);
    expect(daemonCalls).toBe(3);
    pendingChecks.shift()?.(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(installs).toBe(1);
    coordinator.dispose();
  });

  test("showing a hidden window cancels the shorter hidden timer and grants a full visible grace", async () => {
    const clock = createFakeClock();
    let installs = 0;
    const coordinator = createAutoUpdateCoordinator({
      checkForUpdates: () => {},
      installUpdate: () => {
        installs += 1;
      },
      hiddenIdleDelayMs: 10_000,
      visibleIdleDelayMs: 30_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      log: () => {},
    });

    coordinator.setWindowHidden(true);
    coordinator.setUpdateState("ready");
    coordinator.setRendererIdle({ idle: true, panelOpen: false });

    // 5s into the 10s hidden timer, user shows and focuses the window.
    await clock.advance(5_000);
    coordinator.setWindowHidden(false);

    // Passing the original 10s hidden deadline must NOT restart the visible window.
    await clock.advance(10_000);
    expect(installs).toBe(0);

    // Full 30s visible grace from when the window was shown must elapse first.
    await clock.advance(19_999);
    expect(installs).toBe(0);
    await clock.advance(1);
    expect(installs).toBe(1);
    coordinator.dispose();
  });

  test("focusing a hidden window during an in-flight daemon check aborts install and reapplies visible grace", async () => {
    const clock = createFakeClock();
    let installs = 0;
    let daemonCalls = 0;
    let resolveFirst: ((idle: boolean) => void) | undefined;
    const coordinator = createAutoUpdateCoordinator({
      checkForUpdates: () => {},
      installUpdate: () => {
        installs += 1;
      },
      isDaemonIdle: () => {
        daemonCalls += 1;
        if (daemonCalls === 1) {
          return new Promise<boolean>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve(true);
      },
      hiddenIdleDelayMs: 10_000,
      visibleIdleDelayMs: 30_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      log: () => {},
    });

    coordinator.setWindowHidden(true);
    coordinator.setUpdateState("ready");
    coordinator.setRendererIdle({ idle: true, panelOpen: false });

    // Hidden countdown fires daemon check #1.
    await clock.advance(10_000);
    expect(daemonCalls).toBe(1);

    // User focuses the window while check #1 is still in flight.
    coordinator.setWindowHidden(false);
    resolveFirst?.(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(installs).toBe(0);

    // Visible 30s grace applies cleanly, then check #2 completes the install.
    await clock.advance(29_999);
    expect(installs).toBe(0);
    await clock.advance(1);
    expect(daemonCalls).toBe(2);
    expect(installs).toBe(1);
    coordinator.dispose();
  });

  test("redundant idle reports during daemon-busy backoff do not re-probe early", async () => {
    const clock = createFakeClock();
    let installs = 0;
    let daemonCalls = 0;
    let daemonIdle = false;
    const coordinator = createAutoUpdateCoordinator({
      checkForUpdates: () => {},
      installUpdate: () => {
        installs += 1;
      },
      isDaemonIdle: () => {
        daemonCalls += 1;
        return Promise.resolve(daemonIdle);
      },
      hiddenIdleDelayMs: 10_000,
      daemonBusyRetryMs: 30_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      log: () => {},
    });

    coordinator.setWindowHidden(true);
    coordinator.setUpdateState("ready");
    coordinator.setRendererIdle({ idle: true, panelOpen: false });

    await clock.advance(10_000);
    expect(daemonCalls).toBe(1);
    expect(installs).toBe(0);

    // Redundant idle snapshot 5s into the 30s retry window must keep the backoff intact.
    await clock.advance(5_000);
    coordinator.setRendererIdle({ idle: true, panelOpen: false });
    await clock.advance(24_999);
    expect(daemonCalls).toBe(1);

    daemonIdle = true;
    await clock.advance(1);
    expect(daemonCalls).toBe(2);
    expect(installs).toBe(1);
    coordinator.dispose();
  });

  test("throttles opportunistic update checks and skips while already checking or ready", () => {
    const clock = createFakeClock();
    let checks = 0;
    const coordinator = createAutoUpdateCoordinator({
      checkForUpdates: () => {
        checks += 1;
      },
      installUpdate: () => {},
      minCheckIntervalMs: 120_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      log: () => {},
    });

    coordinator.requestOpportunisticCheck();
    coordinator.requestOpportunisticCheck();
    expect(checks).toBe(1);

    clock.advance(119_000);
    coordinator.requestOpportunisticCheck();
    expect(checks).toBe(1);

    clock.advance(2_000);
    coordinator.requestOpportunisticCheck();
    expect(checks).toBe(2);

    // No check while already ready.
    coordinator.setUpdateState("ready");
    clock.advance(300_000);
    coordinator.requestOpportunisticCheck();
    expect(checks).toBe(2);
    coordinator.dispose();
  });
});
