import { lstat, stat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const defaultProjectDirectory = (home: string) => join(home, "projects", "overseer");

/** Match standalone startup without creating the project or the ledger. */
export function cliLedgerPath(environment: NodeJS.ProcessEnv, homeDirectory = homedir()) {
  const project = environment.OVERSEER_PROJECT_DIR || defaultProjectDirectory(homeDirectory);
  return environment.OVERSEER_DATABASE ?? join(project, ".overseer", "overseer.sqlite");
}

export async function overseerProjectDirectory(
  environment: NodeJS.ProcessEnv,
  homeDirectory = homedir(),
): Promise<string> {
  const configured = environment.OVERSEER_PROJECT_DIR;
  const directory = configured || defaultProjectDirectory(homeDirectory);
  if (!configured) {
    const home = await stat(homeDirectory).catch(() => undefined);
    if (!home?.isDirectory()) {
      throw new Error("Overseer requires an existing home directory");
    }
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return directory;
}

async function pathExists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

export function macLedgerPaths(home: string) {
  return {
    installed: join(home, "Library", "Application Support", "Overseer", "overseer.sqlite"),
    previous: cliLedgerPath({}, home),
  };
}

export function linuxLedgerPaths(home: string, environment: NodeJS.ProcessEnv = process.env) {
  const configured = environment.XDG_DATA_HOME;
  const dataHome =
    configured && isAbsolute(configured) ? configured : join(home, ".local", "share");
  return {
    installed: join(dataHome, "overseer", "overseer.sqlite"),
    previous: cliLedgerPath({}, home),
  };
}

export async function overseerLedgerPath(
  environment: NodeJS.ProcessEnv,
  desktopOwned: boolean,
  homeDirectory = homedir(),
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  if (!desktopOwned || environment.OVERSEER_PROJECT_DIR) {
    await overseerProjectDirectory(environment, homeDirectory);
    return cliLedgerPath(environment, homeDirectory);
  }
  if (environment.OVERSEER_DATABASE !== undefined) return environment.OVERSEER_DATABASE;

  const { installed, previous } =
    platform === "linux"
      ? linuxLedgerPaths(homeDirectory, environment)
      : macLedgerPaths(homeDirectory);
  if (await pathExists(installed)) return installed;
  // An upgrade must keep serving the existing ledger until the operator migrates it.
  return (await pathExists(previous)) ? previous : installed;
}
