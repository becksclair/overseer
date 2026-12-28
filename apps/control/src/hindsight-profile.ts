import { lstatSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StartupError } from "./daemon-config.ts";
import { linuxLedgerPaths, macLedgerPaths } from "./project-directory.ts";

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

function refuseTestMemory(environment: NodeJS.ProcessEnv) {
  for (const key of Object.keys(environment)) {
    const conflict = /^OVERSEER_HINDSIGHT_(DEV_|FIXTURE_|MCP_URL$)/.exec(key);
    if (conflict)
      throw new StartupError(
        `Remove ${conflict[0]} settings from the installed app's launch environment.`,
      );
  }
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
    refuseTestMemory(host.environment);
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

/**
 * On Linux only a host set up on purpose as the owner's main one opens the production queue.
 * Every other run there is development, as before.
 */
export function linuxHindsightProfile(
  ledgerPath: string,
  desktopInstance: string | undefined,
  host = { home: homedir(), cwd: process.cwd(), environment: process.env },
): HindsightProfile {
  if (host.environment.OVERSEER_PRIMARY_HOST !== "1") return "development";
  if (
    !desktopInstance ||
    ledgerPath !== linuxLedgerPaths(host.home, host.environment).installed ||
    host.cwd !== join(host.home, ".overseer")
  )
    throw new StartupError(
      "OVERSEER_PRIMARY_HOST needs the installed ledger, --desktop-owned with OVERSEER_DESKTOP_INSTANCE, and ~/.overseer as the working directory.",
    );
  refuseTestMemory(host.environment);
  return "production";
}
