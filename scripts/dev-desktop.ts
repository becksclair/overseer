import { watch, type FSWatcher } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { buildDesktopMainArtifacts, cameraWorkerCommand } from "./build-desktop";
import { inheritedPersonalMemoryVariables } from "./dev-environment";

const projectRoot = resolve(import.meta.dir, "..");
const desktopRoot = resolve(projectRoot, "apps/desktop");
const outputRoot = resolve(desktopRoot, "dist");
const electronExecutable = createRequire(resolve(desktopRoot, "package.json"))(
  "electron",
) as string;
const developmentUrl = process.env.OVERSEER_DESKTOP_DEV_URL;
if (!developmentUrl) throw new Error("OVERSEER_DESKTOP_DEV_URL is required");
const childEnvironment: Record<string, string | undefined> = { ...process.env };
for (const name of inheritedPersonalMemoryVariables(childEnvironment))
  delete childEnvironment[name];

type Child = ReturnType<typeof Bun.spawn>;
const children = new Set<Child>();
let electron: Child | undefined;
let electronRestarting = false;
let shuttingDown = false;
let restartTimer: ReturnType<typeof setTimeout> | undefined;
let outputWatcher: FSWatcher | undefined;
let finish: (exitCode: number) => void = () => {};
const finished = new Promise<number>((resolveFinished) => {
  finish = resolveFinished;
});

function spawn(command: string[], cwd = projectRoot): Child {
  const child = Bun.spawn(command, {
    cwd,
    env: childEnvironment,
    stdout: "inherit",
    stderr: "inherit",
  });
  children.add(child);
  void child.exited.finally(() => children.delete(child));
  return child;
}

function startElectron() {
  const child = spawn([electronExecutable, desktopRoot, ...process.argv.slice(2)]);
  electron = child;
  void child.exited.then((exitCode) => {
    if (electron === child && !electronRestarting && !shuttingDown) finish(exitCode);
  });
}

let restartTask = Promise.resolve();
function scheduleElectronRestart() {
  if (!electron || shuttingDown) return;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTask = restartTask.then(async () => {
      if (!electron || shuttingDown) return;
      electronRestarting = true;
      const previous = electron;
      previous.kill("SIGTERM");
      await previous.exited;
      if (!shuttingDown) startElectron();
      electronRestarting = false;
    });
  }, 150);
}

function startMainWatch(entry: string, output: string) {
  const watcher = spawn([
    "bun",
    "build",
    entry,
    "--watch",
    "--target=node",
    "--format=cjs",
    "--external=electron",
    // Dev builds never check for updates; see scripts/build-desktop.ts.
    '--define=OVERSEER_UPDATES_ORIGIN=""',
    '--define=OVERSEER_LINUX_SIGNING_PUBLIC_KEY=""',
    `--outfile=${output}`,
  ]);
  void watcher.exited.then((exitCode) => {
    if (!shuttingDown) finish(exitCode || 1);
  });
  return watcher;
}

async function waitForRendererServer(vite: Child) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (vite.exitCode !== null) throw new Error(`desktop Vite server exited (${vite.exitCode})`);
    try {
      const response = await fetch(new URL("renderer.html", developmentUrl), {
        signal: AbortSignal.timeout(500),
      });
      if (response.ok) return;
    } catch {
      // The server is still starting.
    }
    await Bun.sleep(100);
  }
  throw new Error("desktop Vite server did not become ready");
}

async function shutdown(exitCode: number) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (restartTimer) clearTimeout(restartTimer);
  outputWatcher?.close();
  for (const child of children) {
    if (child.exitCode === null) child.kill("SIGTERM");
  }
  await Promise.allSettled(Array.from(children, (child) => child.exited));
  process.exitCode = exitCode;
}

process.once("SIGINT", () => finish(0));
process.once("SIGTERM", () => finish(0));

let exitCode = 1;
try {
  await buildDesktopMainArtifacts(outputRoot);
  const vite = spawn(["bun", "run", "--cwd", "apps/desktop", "dev:renderer"]);
  for (const name of [
    "owner-detection-worker",
    "owner-face-worker",
    "head-following-worker",
  ] as const) {
    spawn([...cameraWorkerCommand(outputRoot, name), "--watch"]);
  }
  startMainWatch("apps/desktop/src/main.ts", resolve(outputRoot, "main.cjs"));
  startMainWatch("apps/desktop/src/preload.ts", resolve(outputRoot, "preload.cjs"));
  startMainWatch("apps/desktop/src/bubble-preload.ts", resolve(outputRoot, "bubble-preload.cjs"));

  outputWatcher = watch(outputRoot, (_event, filename) => {
    if (filename && ["main.cjs", "preload.cjs", "bubble-preload.cjs"].includes(filename)) {
      scheduleElectronRestart();
    }
  });

  await waitForRendererServer(vite);
  console.log(`Desktop renderer development server ready at ${developmentUrl}`);
  startElectron();
  void vite.exited.then((childExitCode) => {
    if (!shuttingDown) finish(childExitCode || 1);
  });
  exitCode = await finished;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
} finally {
  await shutdown(exitCode);
}
