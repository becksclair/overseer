import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { DesktopRun } from "./desktop-access.ts";
import { createDesktopFiles, type DesktopFiles, type FileOutcome } from "./desktop-files.ts";

const folder = z.strictObject({
  path: z.string().startsWith("/").max(4096),
  dev: z.string().regex(/^[0-9]+$/u),
  ino: z.string().regex(/^[0-9]+$/u),
});
const query = promisify(execFile);

// Internal to one goal. A correction can reopen only the same directory, never
// old handles, permissions or observations. Failed discovery supplies no root.
export type FinderScope = FileOutcome & {
  reopen?: ((state: FileOutcome) => DesktopFiles | undefined) | null;
};

// Only the bundled Finder reader can anchor a new goal. Keep its absolute path
// out of serializable state, even in the controller.
function pin(target: z.infer<typeof folder>) {
  const birth = String(lstatSync(target.path, { bigint: true }).birthtimeNs);
  return (state: FileOutcome) => createDesktopFiles(target.path, { ...target, birth }, state);
}
export async function openFinderFiles(
  env: NodeJS.ProcessEnv,
  run: Pick<DesktopRun, "mode" | "signal" | "dispatchable" | "ready" | "fileScope">,
  helper = join(dirname(process.execPath), "../MacOS/overseer-snapshot"),
): Promise<DesktopFiles | undefined> {
  if (
    process.platform !== "darwin" ||
    run.mode !== "on" ||
    run.signal.aborted ||
    !run.dispatchable()
  )
    return;
  const scope = run.fileScope ?? {};
  if (scope.unconfirmed) return;
  try {
    if (scope.reopen === undefined) {
      // Do not sample Finder again after a failed or interrupted initial lookup.
      scope.reopen = null;
      const args = ["finder-folder"];
      if (env.OVERSEER_SNAPSHOT_DENIED_BUNDLES)
        args.push("--denied-bundles", env.OVERSEER_SNAPSHOT_DENIED_BUNDLES);
      if (env.OVERSEER_SNAPSHOT_DENIED_TITLES)
        args.push("--denied-titles", env.OVERSEER_SNAPSHOT_DENIED_TITLES);
      const { stdout } = await query(helper, args, {
        env: { HOME: homedir(), TMPDIR: tmpdir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
        cwd: "/",
        signal: run.signal,
        timeout: 2500,
        maxBuffer: 16384,
      });
      if (!run.dispatchable() && !(await run.ready())) return;
      if (run.signal.aborted || !run.dispatchable()) return;
      scope.reopen = pin(folder.parse(JSON.parse(stdout)));
    }
    const files = scope.reopen?.(scope);
    if (!files) scope.reopen = null;
    if (files) run.signal.addEventListener("abort", () => files.dispose(), { once: true });
    return files;
  } catch {
    // Inaccessible, ambiguous or denied Finder window. Never log the helper output.
    return;
  }
}
