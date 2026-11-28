import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The desktop app's default port uses the original shared token filename. */
export const DEFAULT_CONTROL_PORT = 8787;
export const defaultControlTokenPath = (port = DEFAULT_CONTROL_PORT) =>
  join(
    homedir(),
    ".overseer",
    port === DEFAULT_CONTROL_PORT ? "control-token" : `control-token-${port}`,
  );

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
 * Both launch modes publish to the listener's owner-only token file. On first use of a custom
 * port file, keep the original shared credential available to existing clients and older daemons.
 */
export async function resolveControlToken(options: {
  environmentToken: string | undefined;
  port: number;
  path?: string;
}): Promise<{ token: string; publish(): Promise<void> }> {
  const path = options.path ?? defaultControlTokenPath(options.port);
  const stored = await readFile(path, "utf8").then(
    (value) => value.trim(),
    () => "",
  );
  const legacy =
    !options.environmentToken && !stored && options.port !== DEFAULT_CONTROL_PORT
      ? await readFile(join(dirname(path), "control-token"), "utf8").then(
          (value) => value.trim(),
          () => "",
        )
      : "";
  const token =
    options.environmentToken || stored || legacy || randomBytes(32).toString("base64url");
  return {
    token,
    // Call once the listener is bound, so a daemon that fails to start never replaces the token
    // of the one already serving.
    async publish() {
      if (token !== stored) await writeToken(path, token);
      else await chmod(path, 0o600);
    },
  };
}
