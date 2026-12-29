import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

/**
 * A daemon that no app started leaves its desktop instance in the private runtime folder of the
 * login. An app with the control token that can read it there is on the same computer. The name
 * comes from the token, so that each app finds its own daemon among several.
 */
function instancePath(token: string, environment: NodeJS.ProcessEnv): string | undefined {
  const folder =
    process.platform === "linux"
      ? environment.XDG_RUNTIME_DIR
      : process.platform === "darwin"
        ? (environment.TMPDIR ?? tmpdir())
        : undefined;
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
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const path = instancePath(token, environment);
  if (!path) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const staging = `${path}.${process.pid}.tmp`;
  await writeFile(staging, instance, { mode: 0o600 });
  await rename(staging, path);
}

/** The instance of the daemon with this token, if it runs on this computer and in this login. */
export function readDesktopInstance(
  token: string,
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const path = instancePath(token, environment);
  if (!path) return;
  try {
    return readFileSync(path, "utf8") || undefined;
  } catch {
    return;
  }
}
