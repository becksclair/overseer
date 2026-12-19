import { execFile } from "node:child_process";
import { hostname } from "node:os";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function desktopCallDevice(
  options: {
    platform?: NodeJS.Platform;
    fallbackHostname?: () => string;
    resolveTimeZone?: () => string | undefined;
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
    const resolved = options.resolveTimeZone
      ? options.resolveTimeZone()
      : Intl.DateTimeFormat().resolvedOptions().timeZone;
    timeZone = resolved?.trim() || undefined;
  } catch {
    // Missing or unavailable host time zone must not prevent startup.
  }
  return {
    kind: "desktop",
    name: name || undefined,
    ...(timeZone ? { timeZone } : {}),
  } as const;
}
