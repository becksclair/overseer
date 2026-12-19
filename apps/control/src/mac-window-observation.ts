import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  DEFAULT_BROWSER_DESKTOP_BUNDLES,
  DEFAULT_DENIED_DESKTOP_BUNDLES,
  DEFAULT_MESSAGING_DESKTOP_BUNDLES,
  DEFAULT_SYSTEM_CHROME_DESKTOP_BUNDLES,
  linuxDesktopAppIdCandidates,
  matchesDesktopBundle,
  normalizeDesktopAppId,
  OVERSEER_DESKTOP_BUNDLES,
  resolveLinuxDesktopAppId,
  stableDesktopWindowId,
  type WindowLookup,
} from "@overseer/protocol";
import {
  captureSkyCuaWindow,
  exchange,
  resolveSkyCuaSocketPath,
  skyCuaClientEnv,
  type SkyCuaWindowTarget,
} from "./sky-cua-client.ts";
import type { CaptureWindow } from "./sky-cua-observation.ts";

const run = promisify(execFile);
const eligible = z
  .array(
    z.object({
      pid: z.int32().positive(),
      id: z.uint32().positive(),
      bundleId: z.string(),
      ownerName: z.string(),
      title: z.string(),
    }),
  )
  .max(64);

/** Recheck the picker policy at the capture boundary. Window metadata stays on the Mac. */
export function macWindowObservation(
  env: NodeJS.ProcessEnv,
  home = homedir(),
  helper = join(dirname(process.execPath), "../MacOS/overseer-snapshot"),
  capture = captureSkyCuaWindow,
): CaptureWindow | undefined {
  const client = join(home, ".local/bin/sky-cua-client");
  const socket = join(home, ".cache/sky-cua/service.sock");
  if (!existsSync(client) || !existsSync(helper)) return;
  const args = ["list-windows", "--exclude-pid", String(process.ppid)];
  for (const [option, value] of [
    ["--denied-bundles", env.OVERSEER_SNAPSHOT_DENIED_BUNDLES],
    ["--denied-titles", env.OVERSEER_SNAPSHOT_DENIED_TITLES],
    ["--denied-domains", env.OVERSEER_SNAPSHOT_DENIED_DOMAINS],
  ] as const) {
    if (value) args.push(option, value);
  }
  const environment = { HOME: home, TMPDIR: tmpdir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  async function query(bin: string, argv: string[], signal: AbortSignal, timeout = 5000) {
    const { stdout } = await run(bin, argv, {
      env: environment,
      cwd: "/",
      signal,
      timeout,
      maxBuffer: 256 * 1024,
    });
    return JSON.parse(stdout);
  }
  async function check(target: WindowLookup, signal: AbortSignal) {
    const window = eligible
      .parse(await query(helper, args, signal))
      .find(
        (item) =>
          item.id === target.windowId &&
          item.pid === target.pid &&
          item.bundleId === target.bundleId,
      );
    if (!window) throw new Error("Selected window unavailable");
    return window.title;
  }
  return async (target, signal, isCurrent) => {
    let png: Uint8Array | undefined;
    try {
      // The installed client starts the signed service if needed. No permission prompts or setup.
      const health = await query(client, ["health"], signal, 25_000);
      if (health?.ok !== true || health.service_socket !== socket) throw new Error();
      if (!isCurrent()) throw new Error();
      const before = await check(target, signal);
      if (!isCurrent()) throw new Error();
      png = await capture(socket, target, signal, isCurrent);
      const verify = async () => {
        if (!isCurrent()) return false;
        // Doctor only reads the service's current grants. Never request a permission here.
        const [title, status] = await Promise.all([
          check(target, signal),
          query(client, ["doctor"], signal),
        ]);
        return isCurrent() && before === title && status?.readiness?.can_capture_screen === true;
      };
      if (!(await verify())) throw new Error();
      return { png, verify };
    } catch {
      png?.fill(0);
      throw new Error("Window observation unavailable");
    }
  };
}

const LINUX_OWN_APPS = OVERSEER_DESKTOP_BUNDLES;
const LINUX_DENIED_BUNDLES = DEFAULT_DENIED_DESKTOP_BUNDLES;
const LINUX_MESSAGING_BUNDLES = DEFAULT_MESSAGING_DESKTOP_BUNDLES;
const LINUX_BROWSER_BUNDLES = DEFAULT_BROWSER_DESKTOP_BUNDLES;
const LINUX_SYSTEM_CHROME_BUNDLES = DEFAULT_SYSTEM_CHROME_DESKTOP_BUNDLES;
const LINUX_SYSTEM_CHROME_OWNERS = new Set([
  "plasmashell",
  "kwin_wayland",
  "krunner",
  "waybar",
  "mako",
  "xembedsniproxy",
  "kaccess",
]);

const linuxWindowsSchema = z.object({
  type: z.literal("list_windows"),
  windows: z.array(
    z.object({
      window_id: z.string(),
      pid: z.int32().positive().nullish(),
      app_id: z.string().nullish(),
      wm_class: z.string().nullish(),
      title: z.string().nullish(),
      hidden: z.boolean().optional(),
    }),
  ),
});

function parsePolicyCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

function matchesBundle(bundleLower: string, set: ReadonlySet<string>): boolean {
  return matchesDesktopBundle(bundleLower, set);
}

/** Recheck the picker policy at the Linux capture boundary through the local sky-cua service. */
export function linuxWindowObservation(
  env: NodeJS.ProcessEnv,
  home = env.HOME ?? homedir(),
  capture: (
    socketPath: string,
    target: SkyCuaWindowTarget,
    signal: AbortSignal,
    isCurrent?: () => boolean,
  ) => Promise<Uint8Array> = captureSkyCuaWindow,
  listWindows?: (
    socketPath: string,
    signal: AbortSignal,
    isCurrent: () => boolean,
  ) => Promise<unknown>,
): CaptureWindow | undefined {
  const client = join(home, ".local/bin/sky-cua-client");
  if (!existsSync(client)) return;
  const expectedSocket = resolveSkyCuaSocketPath(env, home, "linux");
  const environment = skyCuaClientEnv(home, env, "linux");
  const extraDeniedBundles = new Set(parsePolicyCsv(env.OVERSEER_SNAPSHOT_DENIED_BUNDLES));
  const deniedTitles = parsePolicyCsv(env.OVERSEER_SNAPSHOT_DENIED_TITLES);
  const deniedDomains = parsePolicyCsv(env.OVERSEER_SNAPSHOT_DENIED_DOMAINS);

  async function query(argv: string[], signal: AbortSignal, timeout = 5000) {
    const { stdout } = await run(client, argv, {
      env: environment,
      cwd: "/",
      signal,
      timeout,
      maxBuffer: 256 * 1024,
    });
    return JSON.parse(stdout);
  }

  async function check(
    socketPath: string,
    target: WindowLookup,
    signal: AbortSignal,
    isCurrent: () => boolean,
  ) {
    const raw = listWindows
      ? await listWindows(socketPath, signal, isCurrent)
      : await exchange(
          socketPath,
          { type: "list_windows" },
          signal,
          () => !signal.aborted && isCurrent(),
        );
    const { windows } = linuxWindowsSchema.parse(raw);
    for (const entry of windows) {
      if (entry.hidden || !entry.pid) continue;
      const windowId = stableDesktopWindowId(entry.window_id);
      const bundleId = resolveLinuxDesktopAppId(entry.app_id, entry.wm_class, entry.window_id);
      if (!windowId || !bundleId) continue;
      if (
        entry.pid !== target.pid ||
        windowId !== target.windowId ||
        bundleId !== target.bundleId
      ) {
        continue;
      }
      const ownerName = (entry.wm_class ?? bundleId).trim();
      const candidateLowers = linuxDesktopAppIdCandidates(
        entry.app_id,
        entry.wm_class,
        entry.window_id,
      ).map((candidate) => candidate.toLowerCase());
      if (
        entry.pid === process.ppid ||
        entry.pid === process.pid ||
        candidateLowers.some(
          (candidate) =>
            matchesBundle(candidate, LINUX_OWN_APPS) ||
            matchesBundle(candidate, LINUX_SYSTEM_CHROME_BUNDLES) ||
            matchesBundle(candidate, LINUX_DENIED_BUNDLES) ||
            matchesBundle(candidate, extraDeniedBundles) ||
            matchesBundle(candidate, LINUX_MESSAGING_BUNDLES),
        ) ||
        LINUX_SYSTEM_CHROME_OWNERS.has(ownerName)
      ) {
        throw new Error("Selected window unavailable");
      }
      if (
        deniedDomains.length > 0 &&
        candidateLowers.some((candidate) => matchesBundle(candidate, LINUX_BROWSER_BUNDLES))
      ) {
        throw new Error("Selected window unavailable");
      }
      const title = (entry.title ?? "").trim();
      if (deniedTitles.length > 0) {
        const titleLower = title.toLowerCase();
        if (!titleLower || deniedTitles.some((needle) => titleLower.includes(needle))) {
          throw new Error("Selected window unavailable");
        }
      }
      const rawAppId =
        typeof entry.app_id === "string" && entry.app_id.trim() ? entry.app_id.trim() : undefined;
      const nativeAppId =
        rawAppId && normalizeDesktopAppId(rawAppId) !== bundleId ? rawAppId : undefined;
      return { nativeWindowId: entry.window_id, nativeAppId, title };
    }
    throw new Error("Selected window unavailable");
  }

  return async (target, signal, isCurrent) => {
    let png: Uint8Array | undefined;
    try {
      const health = await query(["health"], signal, 25_000);
      if (health?.ok !== true || health.service_socket !== expectedSocket) throw new Error();
      if (!isCurrent()) throw new Error();
      const before = await check(expectedSocket, target, signal, isCurrent);
      if (!isCurrent()) throw new Error();
      png = await capture(
        expectedSocket,
        {
          ...target,
          nativeWindowId: before.nativeWindowId,
          ...(before.nativeAppId ? { nativeAppId: before.nativeAppId } : {}),
        },
        signal,
        isCurrent,
      );
      const verify = async () => {
        if (!isCurrent()) return false;
        const [after, status] = await Promise.all([
          check(expectedSocket, target, signal, isCurrent),
          query(["doctor"], signal),
        ]);
        return (
          isCurrent() &&
          after.nativeWindowId === before.nativeWindowId &&
          after.title === before.title &&
          status?.readiness?.can_capture_screen === true
        );
      };
      if (!(await verify())) throw new Error();
      return { png, verify };
    } catch {
      png?.fill(0);
      throw new Error("Window observation unavailable");
    }
  };
}

/** Platform-appropriate desktop window observation boundary (macOS or Linux). */
export function desktopWindowObservation(
  env: NodeJS.ProcessEnv = process.env,
  home = env.HOME ?? homedir(),
): CaptureWindow | undefined {
  if (process.platform === "darwin") return macWindowObservation(env, home);
  if (process.platform === "linux") return linuxWindowObservation(env, home);
  return undefined;
}
