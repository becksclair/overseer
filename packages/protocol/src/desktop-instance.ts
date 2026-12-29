import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

/** The user's own temporary folder, as macOS knows it. */
const macUserFolder = () =>
  execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim();

/**
 * The private folder of the login. On a Mac the system is asked for it, because a service can run
 * without TMPDIR and would then use a folder that the app does not read and everybody can write.
 */
export function loginFolder(
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  askMac = macUserFolder,
): string | undefined {
  if (platform === "linux") return environment.XDG_RUNTIME_DIR;
  if (platform !== "darwin") return;
  try {
    return askMac();
  } catch {
    return;
  }
}

/**
 * A daemon that no app started leaves its desktop instance in the private folder of the login. An
 * app with the control token that can read it there is on the same computer. The name comes from the
 * token, so that each app finds its own daemon among several.
 */
function instancePath(token: string, folder: string | undefined): string | undefined {
  if (!folder || !isAbsolute(folder)) return;
  const name = createHash("sha256").update(`overseer desktop ${token}`).digest("hex").slice(0, 32);
  return join(folder, "overseer", `desktop-${name}`);
}

/**
 * It stays after a stop, so that an app can already open its window while the daemon restarts. An
 * old one opens nothing, and the login clears it.
 */
export async function publishDesktopInstance(
  instance: string,
  token: string,
  folder = loginFolder(),
): Promise<void> {
  const path = instancePath(token, folder);
  if (!path) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const staging = `${path}.${process.pid}.tmp`;
  await writeFile(staging, instance, { mode: 0o600 });
  await rename(staging, path);
}

/** The instance of the daemon with this token, if it runs on this computer and in this login. */
export function readDesktopInstance(token: string, folder = loginFolder()): string | undefined {
  const path = instancePath(token, folder);
  if (!path) return;
  try {
    return readFileSync(path, "utf8") || undefined;
  } catch {
    return;
  }
}
