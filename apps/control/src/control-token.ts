import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const defaultControlTokenPath = () => join(homedir(), ".overseer", "control-token");
/** The port the desktop app targets by default; only its daemon publishes the token file. */
export const DEFAULT_CONTROL_PORT = 8787;

async function writeToken(path: string, token: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const staging = `${path}.${process.pid}.tmp`;
  await writeFile(staging, `${token}\n`, { mode: 0o600 });
  await chmod(staging, 0o600);
  await rename(staging, path);
}

/**
 * Resolve the admin control token shared with the desktop app on this machine.
 *
 * `OVERSEER_CONTROL_TOKEN` wins; otherwise the owner-only token file is read, or created on first
 * use. The daemon on the default port publishes whichever token it uses to that file, so a
 * Finder-launched app pairs with it even when the daemon was started with an explicit token.
 */
export async function resolveControlToken(options: {
  environmentToken: string | undefined;
  port: number;
  path?: string;
}): Promise<{ token: string; publish(): Promise<void> }> {
  const path = options.path ?? defaultControlTokenPath();
  const stored = await readFile(path, "utf8").then(
    (value) => value.trim(),
    () => "",
  );
  const token = options.environmentToken || stored || randomBytes(32).toString("base64url");
  const publishes = options.port === DEFAULT_CONTROL_PORT || !options.environmentToken;
  return {
    token,
    // Call once the listener is bound, so a daemon that fails to start never replaces the token
    // of the one already serving.
    async publish() {
      if (publishes && token !== stored) await writeToken(path, token);
      else if (stored) await chmod(path, 0o600);
    },
  };
}
