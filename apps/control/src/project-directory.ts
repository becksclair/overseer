import { stat, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export async function overseerProjectDirectory(
  environment: NodeJS.ProcessEnv,
  homeDirectory = homedir(),
): Promise<string> {
  const configured = environment.OVERSEER_PROJECT_DIR;
  const directory = configured || join(homeDirectory, "projects", "overseer");
  if (!configured) {
    const home = await stat(homeDirectory).catch(() => undefined);
    if (!home?.isDirectory()) {
      throw new Error("Overseer requires an existing home directory");
    }
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return directory;
}

export async function opencodeProjectDirectory(projectDirectory: string): Promise<string> {
  return await realpath(projectDirectory);
}
