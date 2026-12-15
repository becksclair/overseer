import { execFile } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { DesktopRun } from "./desktop-access.ts";
import { createDesktopFiles, type DesktopFiles } from "./desktop-files.ts";

const folder = z.strictObject({
  path: z.string().startsWith("/").max(4096),
  dev: z.string().regex(/^[0-9]+$/u),
  ino: z.string().regex(/^[0-9]+$/u),
});
const query = promisify(execFile);

// The caller supplies authority. Only the local, bundled Finder reader supplies a root.
// This is called once before dispatch, so a tool cannot navigate to widen its own grant.
export async function openFinderFiles(
  env: NodeJS.ProcessEnv,
  run: Pick<DesktopRun, "mode" | "signal" | "dispatchable" | "ready">,
  helper = join(dirname(process.execPath), "../MacOS/overseer-snapshot"),
): Promise<DesktopFiles | undefined> {
  if (
    process.platform !== "darwin" ||
    run.mode !== "on" ||
    run.signal.aborted ||
    !run.dispatchable()
  )
    return;
  const args = ["finder-folder"];
  if (env.OVERSEER_SNAPSHOT_DENIED_BUNDLES)
    args.push("--denied-bundles", env.OVERSEER_SNAPSHOT_DENIED_BUNDLES);
  if (env.OVERSEER_SNAPSHOT_DENIED_TITLES)
    args.push("--denied-titles", env.OVERSEER_SNAPSHOT_DENIED_TITLES);
  try {
    const { stdout } = await query(helper, args, {
      env: { HOME: homedir(), TMPDIR: tmpdir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      cwd: "/",
      signal: run.signal,
      timeout: 2500,
      maxBuffer: 16384,
    });
    if (!run.dispatchable() && !(await run.ready())) return;
    if (run.signal.aborted || !run.dispatchable()) return;
    const target = folder.parse(JSON.parse(stdout));
    const files = createDesktopFiles(target.path, target);
    if (files) run.signal.addEventListener("abort", () => files.dispose(), { once: true });
    return files;
  } catch {
    // Inaccessible, ambiguous or denied Finder window. Never log the helper output.
    return;
  }
}
