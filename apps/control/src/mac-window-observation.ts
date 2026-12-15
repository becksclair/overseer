import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { WindowLookup } from "@overseer/protocol";
import { captureSkyCuaWindow } from "./sky-cua-client.ts";
import type { CaptureWindow } from "./sky-cua-observation.ts";

const run = promisify(execFile);
const eligible = z
  .array(
    z.object({
      pid: z.int32().positive(),
      id: z.uint32().positive(),
      bundleId: z.string(),
      ownerName: z.string(),
      title: z.string(),
    }),
  )
  .max(64);

/** Recheck the picker policy at the capture boundary. Window metadata stays on the Mac. */
export function macWindowObservation(
  env: NodeJS.ProcessEnv,
  home = homedir(),
  helper = join(dirname(process.execPath), "../MacOS/overseer-snapshot"),
  capture = captureSkyCuaWindow,
): CaptureWindow | undefined {
  const client = join(home, ".local/bin/sky-cua-client");
  const socket = join(home, ".cache/sky-cua/service.sock");
  if (!existsSync(client) || !existsSync(helper)) return;
  const args = ["list-windows", "--exclude-pid", String(process.ppid)];
  for (const [option, value] of [
    ["--denied-bundles", env.OVERSEER_SNAPSHOT_DENIED_BUNDLES],
    ["--denied-titles", env.OVERSEER_SNAPSHOT_DENIED_TITLES],
    ["--denied-domains", env.OVERSEER_SNAPSHOT_DENIED_DOMAINS],
  ] as const) {
    if (value) args.push(option, value);
  }
  const environment = { HOME: home, TMPDIR: tmpdir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  async function query(bin: string, argv: string[], signal: AbortSignal, timeout = 5000) {
    const { stdout } = await run(bin, argv, {
      env: environment,
      cwd: "/",
      signal,
      timeout,
      maxBuffer: 256 * 1024,
    });
    return JSON.parse(stdout);
  }
  async function check(target: WindowLookup, signal: AbortSignal) {
    const window = eligible
      .parse(await query(helper, args, signal))
      .find(
        (item) =>
          item.id === target.windowId &&
          item.pid === target.pid &&
          item.bundleId === target.bundleId,
      );
    if (!window) throw new Error("Selected window unavailable");
    return window.title;
  }
  return async (target, signal, isCurrent) => {
    let png: Uint8Array | undefined;
    try {
      // The installed client starts the signed service if needed. No permission prompts or setup.
      const health = await query(client, ["health"], signal, 25_000);
      if (health?.ok !== true || health.service_socket !== socket) throw new Error();
      if (!isCurrent()) throw new Error();
      const before = await check(target, signal);
      if (!isCurrent()) throw new Error();
      png = await capture(socket, target, signal, isCurrent);
      const verify = async () => {
        if (!isCurrent()) return false;
        // Doctor only reads the service's current grants. Never request a permission here.
        const [title, status] = await Promise.all([
          check(target, signal),
          query(client, ["doctor"], signal),
        ]);
        return isCurrent() && before === title && status?.readiness?.can_capture_screen === true;
      };
      if (!(await verify())) throw new Error();
      return { png, verify };
    } catch {
      png?.fill(0);
      throw new Error("Window observation unavailable");
    }
  };
}
