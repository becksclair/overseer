import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { DesktopRun } from "./desktop-access.ts";
import { createDesktopFiles, type DesktopFiles, type FileOutcome } from "./desktop-files.ts";
import { visibleName } from "./desktop-files-tools.ts";

const folder = z.strictObject({
  path: z.string().startsWith("/").max(4096),
  dev: z.string().regex(/^[0-9]+$/u),
  ino: z.string().regex(/^[0-9]+$/u),
});
const query = promisify(execFile);
const selected = folder.extend({
  name: z.string().refine(visibleName),
  fileDev: folder.shape.dev,
  fileIno: folder.shape.ino,
  quarantinedAt: z.int().nonnegative(),
  originHash: z.string().regex(/^[0-9a-f]{64}$/u),
});

function finderReader(helper: string, env: NodeJS.ProcessEnv) {
  const deny: string[] = [];
  if (env.OVERSEER_SNAPSHOT_DENIED_BUNDLES)
    deny.push("--denied-bundles", env.OVERSEER_SNAPSHOT_DENIED_BUNDLES);
  if (env.OVERSEER_SNAPSHOT_DENIED_TITLES)
    deny.push("--denied-titles", env.OVERSEER_SNAPSHOT_DENIED_TITLES);
  return async (args: string[], signal: AbortSignal): Promise<unknown> => {
    const { stdout } = await query(helper, [...args, ...deny], {
      env: { HOME: homedir(), TMPDIR: tmpdir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      cwd: "/",
      signal,
      timeout: 2500,
      maxBuffer: 16384,
    });
    return JSON.parse(stdout);
  };
}

// Internal to one goal. A correction can reopen only the same directory, never
// old handles, permissions or observations. Failed discovery supplies no root.
export type FinderScope = FileOutcome & {
  reopen?: ((state: FileOutcome) => DesktopFiles | undefined) | null;
};

// Only the bundled Finder reader can anchor a new goal. Keep its absolute path
// out of serializable state, even in the controller.
function pin(target: z.infer<typeof folder>, reader: ReturnType<typeof finderReader>) {
  const birth = String(lstatSync(target.path, { bigint: true }).birthtimeNs);
  // Only a replacement of this same goal can inherit its confirmed browser inputs.
  const origins = new Map<string, number>();
  return (state: FileOutcome) =>
    createDesktopFiles(target.path, { ...target, birth }, state, {
      origins,
      async read(windowId, signal) {
        if (!Number.isSafeInteger(windowId) || windowId < 1) return;
        try {
          const answer = await reader(
            ["finder-selection", "--window-id", String(windowId)],
            signal,
          );
          return selected.safeParse(answer).data;
        } catch {
          return;
        }
      },
    });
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
      const reader = finderReader(helper, env);
      const target = folder.parse(await reader(["finder-folder"], run.signal));
      if (!run.dispatchable() && !(await run.ready())) return;
      if (run.signal.aborted || !run.dispatchable()) return;
      scope.reopen = pin(target, reader);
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
