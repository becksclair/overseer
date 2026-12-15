import { lstatSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StartupError } from "./daemon-config.ts";
import { macLedgerPaths } from "./project-directory.ts";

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
  const { installed, previous } = macLedgerPaths(accountHome);
  const bundles = [accountHome, "/"].map((root) =>
    join(root, "Applications/Overseer.app/Contents"),
  );
  // When the app would adopt the previous project ledger, protect that file too.
  // Reserve its location before a development daemon can seed a future app profile.
  const protectPrevious =
    !lstatSync(installed, { throwIfNoEntry: false }) &&
    bundles.some((bundle) =>
      statSync(join(bundle, "Helpers/overseerd"), { throwIfNoEntry: false })?.isFile(),
    );
  if (
    (ledgerPath === installed ||
      (protectPrevious &&
        ledgerPath === previous &&
        lstatSync(previous, { throwIfNoEntry: false })?.isFile())) &&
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
    for (const contents of bundles) {
      if (
        host.executable === join(contents, "Helpers/overseerd") &&
        host.parent() === join(contents, "MacOS/Overseer")
      )
        return "production";
    }
  }
  if (
    ledgerPath === installed ||
    sameFile(ledgerPath, installed) ||
    (protectPrevious && (ledgerPath === previous || sameFile(ledgerPath, previous)))
  )
    throw new StartupError("The installed Overseer ledger requires its owning desktop app.");
  return "development";
}
