import { execFile } from "node:child_process";
import { userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { skyCuaClientEnv } from "./sky-cua-client.ts";

const handlers = z.array(
  z.object({ LSHandlerURLScheme: z.string().optional(), LSHandlerRoleAll: z.string().optional() }),
);

/** A Mac lists only what differs from its own choice, which is Safari. */
export async function macBrowser(list: Promise<string>) {
  const json = await list.catch((error: { code?: unknown }) => {
    // plutil's answer when nothing at all was ever chosen: there is no list, or no file for it.
    if (error.code === 1) return "[]";
    throw error;
  });
  const web = handlers.parse(JSON.parse(json)).find((h) => h.LSHandlerURLScheme === "https");
  return web?.LSHandlerRoleAll ?? "com.apple.Safari";
}

/** The ID that the browser's windows carry too: a bundle ID, or on Linux its desktop entry's name. */
export async function readDefaultBrowser(platform: NodeJS.Platform = process.platform) {
  // A daemon that runs as a service can have a home of its own, without the account's choice.
  const home = userInfo().homedir;
  const run = async (command: string, args: string[]) =>
    (
      await promisify(execFile)(command, args, {
        env: skyCuaClientEnv(home, process.env, platform),
        timeout: 10_000,
      })
    ).stdout.trim();
  if (platform === "linux")
    return (await run("xdg-settings", ["get", "default-web-browser"])).replace(/\.desktop$/u, "");
  const services = "Library/Preferences/com.apple.LaunchServices";
  const file = join(home, services, "com.apple.launchservices.secure.plist");
  return macBrowser(run("plutil", ["-extract", "LSHandlers", "json", "-o", "-", file]));
}

/** Each call gives the browser known so far and looks again, so a new choice counts soon after. */
export function defaultBrowser(read = readDefaultBrowser): () => string | undefined {
  let known: string | undefined;
  const look = () =>
    void read().then(
      (id) => (known = id || undefined),
      () => {},
    );
  look();
  return () => {
    look();
    return known;
  };
}
