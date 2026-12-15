import { execFile } from "node:child_process";
import { hostname } from "node:os";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function desktopCallDevice() {
  let name = hostname();
  if (process.platform === "darwin") {
    try {
      const { stdout } = await run("/usr/sbin/scutil", ["--get", "ComputerName"], { timeout: 500 });
      name = stdout.trim() || name;
    } catch {
      // A Mac without a configured ComputerName can still report its host name.
    }
  }
  return { kind: "desktop", name: name || undefined } as const;
}
