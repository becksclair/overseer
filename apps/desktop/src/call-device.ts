import { execFile } from "node:child_process";
import { readlink } from "node:fs/promises";
import { hostname } from "node:os";
import { promisify } from "node:util";

const run = promisify(execFile);

/** The computer's zone now. Node keeps the one it started with, so after a trip it is wrong. */
export async function systemTimeZone(
  localTime = () => readlink("/etc/localtime"),
): Promise<string | undefined> {
  try {
    const [, zone] = (await localTime()).split("/zoneinfo/");
    if (zone)
      return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    // Windows has no such link, and an unknown zone must not prevent startup.
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone.trim() || undefined;
  } catch {
    return undefined;
  }
}

const ZONE_CHECK_MS = 30_000;

/** Calls back when the computer moves to another zone, until the returned function is called. */
export function watchTimeZone(
  known: string | undefined,
  moved: (timeZone: string) => void,
  resolveTimeZone: () => Promise<string | undefined> = systemTimeZone,
  everyMs = ZONE_CHECK_MS,
) {
  const timer = setInterval(async () => {
    const timeZone = await resolveTimeZone();
    if (!timeZone || timeZone === known) return;
    known = timeZone;
    moved(timeZone);
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

export async function desktopCallDevice(
  options: {
    platform?: NodeJS.Platform;
    fallbackHostname?: () => string;
    resolveTimeZone?: () => string | undefined | Promise<string | undefined>;
    exec?: (file: string, args: string[], opts: { timeout: number }) => Promise<{ stdout: string }>;
  } = {},
) {
  const platform = options.platform ?? process.platform;
  const exec = options.exec ?? run;
  let name = (options.fallbackHostname ?? hostname)();
  if (platform === "darwin") {
    try {
      const { stdout } = await exec("/usr/sbin/scutil", ["--get", "ComputerName"], {
        timeout: 500,
      });
      name = stdout.trim() || name;
    } catch {
      // A Mac without a configured ComputerName can still report its host name.
    }
  } else if (platform === "linux") {
    try {
      const { stdout } = await exec("hostnamectl", ["--pretty"], { timeout: 500 });
      name = stdout.trim() || name;
    } catch {
      // Fall back to os.hostname() when systemd-hostnamed is absent or pretty hostname is unset.
    }
  }
  let timeZone: string | undefined;
  try {
    timeZone = (await (options.resolveTimeZone ?? systemTimeZone)())?.trim() || undefined;
  } catch {
    // Missing or unavailable host time zone must not prevent startup.
  }
  return {
    kind: "desktop",
    name: name || undefined,
    ...(timeZone ? { timeZone } : {}),
  } as const;
}
