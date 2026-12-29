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
  skyCuaClient,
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
  ownHome = homedir(),
  helper = join(dirname(process.execPath), "../MacOS/overseer-snapshot"),
  capture = captureSkyCuaWindow,
): CaptureWindow | undefined {
  const { path: client, home, isInstalled } = skyCuaClient(env, ownHome);
  const socket = join(home, ".cache/sky-cua/service.sock");
  if (!isInstalled || !existsSync(helper)) return;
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

const MAX_WINDOW_STATE_BYTES = 16 * 1024 * 1024;
const ALLOWED_INTERNAL_BROWSER_SCHEMES = new Set(["about:", "chrome:", "edge:"]);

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

function linuxWindowStateSchema(expectedWindowId: string, expectedPid?: number) {
  return z.object({
    type: z.literal("get_app_state_for_window"),
    snapshot: z.object({
      focused_app: z.object({
        window_handle: z.literal(expectedWindowId),
        ...(expectedPid !== undefined ? { pid: z.literal(expectedPid) } : {}),
      }),
      browser_url: z.string().nullish(),
    }),
  });
}

function parsePolicyCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

const DENIED_DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_MAPPED_IPV6_HEX_PATTERN = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/i;
const IPV4_MAPPED_IPV6_QUAD_PATTERN = /^\[::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\]$/i;
const IPV4_COMPAT_IPV6_HEX_PATTERN = /^\[::([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/i;
const SAFE_ABOUT_PAGES = new Set(["blank", "newtab", "home", "preferences", "settings", "about"]);
const SAFE_INTERNAL_BROWSER_HOSTS = new Set([
  "newtab",
  "settings",
  "extensions",
  "flags",
  "version",
  "about",
  "help",
  "components",
  "gpu",
  "system",
]);

function normalizeParsedHost(hostname: string): string {
  const lower = hostname.trim().toLowerCase().replace(/\.$/u, "");
  const mappedOrCompatHex =
    IPV4_MAPPED_IPV6_HEX_PATTERN.exec(lower) ?? IPV4_COMPAT_IPV6_HEX_PATTERN.exec(lower);
  if (mappedOrCompatHex) {
    const hi = Number.parseInt(mappedOrCompatHex[1]!, 16);
    const lo = Number.parseInt(mappedOrCompatHex[2]!, 16);
    return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
  }
  const quadMatch = IPV4_MAPPED_IPV6_QUAD_PATTERN.exec(lower);
  if (quadMatch) {
    return quadMatch[1]!;
  }
  return lower;
}

function canonicalizeDeniedDomain(entry: string): string | undefined {
  const trimmed = entry.trim();
  if (!trimmed || /[/?#@\\]/.test(trimmed)) return undefined;
  const stripped = trimmed.replace(/^\.+|\.+$/g, "");
  if (!stripped || stripped.includes("..")) return undefined;
  const candidate =
    stripped.includes(":") && !(stripped.startsWith("[") && stripped.endsWith("]"))
      ? `[${stripped}]`
      : stripped;
  let parsed: URL;
  try {
    parsed = new URL(`http://${candidate}`);
  } catch {
    return undefined;
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    return undefined;
  }
  const host = normalizeParsedHost(parsed.hostname);
  if (!host) return undefined;
  if (host.startsWith("[") && host.endsWith("]")) return host;
  if (host.length > 253) return undefined;
  const labels = host.split(".");
  if (labels.some((label) => !DENIED_DOMAIN_LABEL_PATTERN.test(label))) return undefined;
  return host;
}

type DeniedDomainsPolicy =
  | { active: false }
  | { active: true; invalid: true }
  | { active: true; invalid: false; domains: string[] };

function parseDeniedDomainsPolicy(raw: string | undefined): DeniedDomainsPolicy {
  const entries = parsePolicyCsv(raw);
  if (entries.length === 0) return { active: false };
  const domains: string[] = [];
  for (const entry of entries) {
    const canonical = canonicalizeDeniedDomain(entry);
    if (!canonical) return { active: true, invalid: true };
    domains.push(canonical);
  }
  return { active: true, invalid: false, domains };
}

function matchesBundle(bundleLower: string, set: ReadonlySet<string>): boolean {
  return matchesDesktopBundle(bundleLower, set);
}

function matchesDeniedDomain(host: string, deniedDomains: readonly string[]): boolean {
  const lower = host.trim().toLowerCase().replace(/\.+$/, "");
  if (!lower) return false;
  return deniedDomains.some((domain) => lower === domain || lower.endsWith(`.${domain}`));
}

function isValidCanonicalDnsHost(host: string): boolean {
  if (!host || host.length > 253) return false;
  return host.split(".").every((label) => DENIED_DOMAIN_LABEL_PATTERN.test(label));
}

function verifyLinuxBrowserUrl(
  rawUrl: string | null | undefined,
  deniedDomainsPolicy: DeniedDomainsPolicy,
): string {
  if (deniedDomainsPolicy.active && deniedDomainsPolicy.invalid) {
    throw new Error("Selected window unavailable");
  }
  const trimmed = rawUrl?.trim();
  if (!trimmed || /[\p{Cc}\s]/u.test(trimmed)) throw new Error("Selected window unavailable");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Selected window unavailable");
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    const host = normalizeParsedHost(parsed.hostname);
    const isBracketedIpv6 = host.startsWith("[") && host.endsWith("]");
    if (!host || (!isBracketedIpv6 && !isValidCanonicalDnsHost(host))) {
      throw new Error("Selected window unavailable");
    }
    const deniedDomains = deniedDomainsPolicy.active ? deniedDomainsPolicy.domains : [];
    if (matchesDeniedDomain(host, deniedDomains)) {
      throw new Error("Selected window unavailable");
    }
    return parsed.href;
  }
  if (parsed.protocol === "file:") {
    const lower = trimmed.toLowerCase();
    const host = parsed.hostname.toLowerCase();
    const isLocalFile =
      (host === "" || host === "localhost") &&
      (lower.startsWith("file:///") || /^file:\/\/localhost\//i.test(trimmed)) &&
      !trimmed.includes("\\") &&
      !parsed.pathname.startsWith("//") &&
      !/^file:\/\/\/\/+/i.test(trimmed) &&
      !/^file:\/\/localhost\/\//i.test(trimmed);
    if (isLocalFile) {
      return parsed.href;
    }
    throw new Error("Selected window unavailable");
  }
  if (parsed.protocol === "about:") {
    const page = parsed.pathname.toLowerCase();
    if (!SAFE_ABOUT_PAGES.has(page) || parsed.search !== "") {
      throw new Error("Selected window unavailable");
    }
    return parsed.href;
  }
  if (ALLOWED_INTERNAL_BROWSER_SCHEMES.has(parsed.protocol)) {
    const host = parsed.hostname.toLowerCase();
    if (
      !trimmed.toLowerCase().startsWith(`${parsed.protocol}//`) ||
      !SAFE_INTERNAL_BROWSER_HOSTS.has(host) ||
      parsed.search !== ""
    ) {
      throw new Error("Selected window unavailable");
    }
    return parsed.href;
  }
  throw new Error("Selected window unavailable");
}

/** Recheck the picker policy at the Linux capture boundary through the local sky-cua service. */
export function linuxWindowObservation(
  env: NodeJS.ProcessEnv,
  ownHome = env.HOME ?? homedir(),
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
  const { path: client, home, isInstalled } = skyCuaClient(env, ownHome);
  if (!isInstalled) return;
  const expectedSocket = resolveSkyCuaSocketPath(env, home, "linux");
  const environment = skyCuaClientEnv(home, env, "linux");
  const extraDeniedBundles = new Set(parsePolicyCsv(env.OVERSEER_SNAPSHOT_DENIED_BUNDLES));
  const deniedTitles = parsePolicyCsv(env.OVERSEER_SNAPSHOT_DENIED_TITLES);
  const deniedDomainsPolicy = parseDeniedDomainsPolicy(env.OVERSEER_SNAPSHOT_DENIED_DOMAINS);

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
    canVerifyBrowserUrl: boolean,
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
      let browserUrl: string | undefined;
      if (
        deniedDomainsPolicy.active &&
        candidateLowers.some((candidate) => matchesBundle(candidate, LINUX_BROWSER_BUNDLES))
      ) {
        if (deniedDomainsPolicy.invalid || !canVerifyBrowserUrl) {
          throw new Error("Selected window unavailable");
        }
        const rawState = await exchange(
          socketPath,
          {
            type: "get_app_state_for_window",
            target: {
              window_id: entry.window_id,
              pid: target.pid,
              ...(nativeAppId ? { app_id: nativeAppId } : {}),
            },
            capture_screen: "never",
          },
          signal,
          () => !signal.aborted && isCurrent(),
          MAX_WINDOW_STATE_BYTES,
        );
        const state = linuxWindowStateSchema(entry.window_id, target.pid).parse(rawState);
        browserUrl = verifyLinuxBrowserUrl(state.snapshot.browser_url, deniedDomainsPolicy);
      }
      return { nativeWindowId: entry.window_id, nativeAppId, title, browserUrl };
    }
    throw new Error("Selected window unavailable");
  }

  return async (target, signal, isCurrent) => {
    let png: Uint8Array | undefined;
    try {
      const health = await query(["health"], signal, 25_000);
      if (health?.ok !== true || health.service_socket !== expectedSocket) throw new Error();
      const capabilities = new Set(
        Array.isArray(health.capabilities)
          ? health.capabilities.filter((cap: unknown): cap is string => typeof cap === "string")
          : [],
      );
      const canVerifyBrowserUrl =
        capabilities.has("linux.browser_url.v1") && capabilities.has("linux.window_state.v1");
      if (!isCurrent()) throw new Error();
      const before = await check(expectedSocket, target, signal, isCurrent, canVerifyBrowserUrl);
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
        try {
          const [after, status] = await Promise.all([
            check(expectedSocket, target, signal, isCurrent, canVerifyBrowserUrl),
            query(["doctor"], signal),
          ]);
          return (
            isCurrent() &&
            after.nativeWindowId === before.nativeWindowId &&
            after.title === before.title &&
            after.browserUrl === before.browserUrl &&
            status?.readiness?.can_capture_screen === true
          );
        } catch {
          return false;
        }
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
