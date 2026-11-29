/**
 * Gate 0.1: does the Pi brain survive overseerd's packaging?
 *
 *   bun spikes/minimal-harness/src/gate-01-compile.ts [--with-codex-turn]
 *
 * Compiles src/main.ts with the exact flags scripts/build-mac-app.ts uses for overseerd, copies
 * the binary into an empty temp directory (no node_modules anywhere above it), and runs the
 * lazy code paths from there. A trivial compiled baseline gives the size Pi adds.
 */
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "./harness.ts";

const here = import.meta.dir;
const COMPILE_FLAGS = [
  "--no-env-file",
  "build",
  "--compile",
  "--env=disable",
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
];

function compile(entry: string, outfile: string) {
  const started = performance.now();
  const result = spawnSync(process.execPath, [...COMPILE_FLAGS, "--outfile", outfile, entry], {
    encoding: "utf8",
  });
  check(result.status === 0, `compile ${entry}: ${result.stderr}`);
  return Math.round(performance.now() - started);
}

const mib = (bytes: number) => Math.round((bytes / 1024 / 1024) * 10) / 10;

const work = await mkdtemp(join(tmpdir(), "spike-compile-"));
const isolated = await mkdtemp(join(tmpdir(), "spike-run-"));
try {
  const baselineEntry = join(work, "baseline.ts");
  await writeFile(baselineEntry, 'console.log("baseline");\n');
  compile(baselineEntry, join(work, "baseline"));
  const brainMs = compile(join(here, "main.ts"), join(work, "brain"));
  const binary = join(isolated, "overseer-brain-spike");
  await copyFile(join(work, "brain"), binary);
  const [baselineBytes, brainBytes] = await Promise.all([
    stat(join(work, "baseline")).then((s) => s.size),
    stat(binary).then((s) => s.size),
  ]);

  const commands = [["faux"], ["ollama", "gpt-oss:120b-cloud"], ["codex-lazy"]];
  if (process.argv.includes("--with-codex-turn")) commands.push(["codex-turn"]);
  const runs = commands.map((args) => {
    const started = performance.now();
    const result = spawnSync(binary, args, {
      cwd: isolated,
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin",
        HOME: process.env.HOME ?? "",
        ...(process.env.SPIKE_SKIP_BUN_OAUTH && {
          SPIKE_SKIP_BUN_OAUTH: process.env.SPIKE_SKIP_BUN_OAUTH,
        }),
      },
      timeout: 180_000,
    });
    return {
      command: args.join(" "),
      status: result.status,
      ms: Math.round(performance.now() - started),
      stdout: result.stdout.trim().split("\n").at(-1)?.slice(0, 240),
      stderr: result.stderr.trim().slice(0, 400) || undefined,
    };
  });

  console.log(
    JSON.stringify(
      {
        gate: "0.1",
        bun: Bun.version,
        compileMs: brainMs,
        sizeMiB: {
          baseline: mib(baselineBytes),
          brain: mib(brainBytes),
          piAdds: mib(brainBytes - baselineBytes),
        },
        runs,
      },
      null,
      2,
    ),
  );
  // exitCode, not exit(): the finally block must still remove the compiled binaries.
  if (runs.some((r) => r.status !== 0)) process.exitCode = 1;
} finally {
  await rm(work, { recursive: true, force: true });
  await rm(isolated, { recursive: true, force: true });
}
