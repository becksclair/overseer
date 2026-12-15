import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StartupError } from "./daemon-config.ts";

export type HindsightProfile = "production" | "development";

function processOutput(command: string[]) {
  const result = Bun.spawnSync(command, { stderr: "ignore" });
  const output = result.stdout.toString().trim();
  if (!result.success || !output)
    throw new StartupError("Unable to verify the Overseer desktop profile.");
  return output;
}

function sameFile(left: string, right: string) {
  const a = statSync(left, { throwIfNoEntry: false });
  const b = statSync(right, { throwIfNoEntry: false });
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino;
}

/** Never let a development helper drain or modify the installed app's capture queue. */
export function hindsightProfile(
  ledgerPath: string,
  desktopInstance: string | undefined,
  host = {
    home: homedir(),
    cwd: process.cwd(),
    executable: process.execPath,
    environment: process.env,
    accountHome: () => join("/Users", processOutput(["/usr/bin/id", "-un"])),
    parent: () => processOutput(["/bin/ps", "-p", String(process.ppid), "-o", "comm="]),
  },
): HindsightProfile {
  const accountHome = host.accountHome();
  const installed = join(accountHome, "Library/Application Support/Overseer/overseer.sqlite");
  if (
    ledgerPath === installed &&
    desktopInstance &&
    host.home === accountHome &&
    host.cwd === join(accountHome, ".overseer")
  ) {
    for (const key of Object.keys(host.environment)) {
      const conflict = /^OVERSEER_HINDSIGHT_(DEV_|FIXTURE_|MCP_URL$)/.exec(key);
      if (conflict)
        throw new StartupError(
          `Remove ${conflict[0]} settings from the installed app's launch environment.`,
        );
    }
    for (const root of [accountHome, "/"]) {
      const contents = join(root, "Applications/Overseer.app/Contents");
      if (
        host.executable === join(contents, "Helpers/overseerd") &&
        host.parent() === join(contents, "MacOS/Overseer")
      )
        return "production";
    }
  }
  if (ledgerPath === installed || sameFile(ledgerPath, installed))
    throw new StartupError("The installed Overseer ledger requires its owning desktop app.");
  return "development";
}
