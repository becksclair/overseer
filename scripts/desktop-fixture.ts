/**
 * Disposable Mac guest fixture setup, reversible cleanup, and independent scoring CLI
 * for Joe's Computer Use voice evaluation.
 *
 * Usage:
 *   bun run scripts/desktop-fixture.ts setup --root <abs-dir> [--excalidraw-url <url>]
 *   bun run scripts/desktop-fixture.ts clean --root <abs-dir>
 *   bun run scripts/desktop-fixture.ts snapshot (--dir <abs-dir> [--dir <abs-dir> ...] | --manifest <abs-json>)
 *   bun run scripts/desktop-fixture.ts score (--manifest <abs-json> | --root <abs-dir>)
 *     [--evidence <abs-json>] [--require-drawing excalidraw|png|either|both]
 *     [--require-evidence] [--max-stop-drain-ms <ms>]
 */
import {
  cleanDesktopFixture,
  readDesktopFixtureManifest,
  setupDesktopFixture,
  snapshotDirectory,
} from "./desktop-fixture-lib.ts";
import { scoreDesktopFixture, type DrawingRequirement } from "./desktop-fixture-score.ts";

const VALID_DRAWING_REQUIREMENTS = new Set<DrawingRequirement>([
  "excalidraw",
  "png",
  "either",
  "both",
]);

function usage(): string {
  return [
    "Usage:",
    "  bun run scripts/desktop-fixture.ts setup --root <abs-dir> [--excalidraw-url <url>]",
    "  bun run scripts/desktop-fixture.ts clean --root <abs-dir>",
    "  bun run scripts/desktop-fixture.ts snapshot (--dir <abs-dir> [--dir <abs-dir> ...] | --manifest <abs-json>)",
    "  bun run scripts/desktop-fixture.ts score (--manifest <abs-json> | --root <abs-dir>) [--evidence <abs-json>] [--require-drawing excalidraw|png|either|both] [--require-evidence] [--max-stop-drain-ms <ms>]",
  ].join("\n");
}

function parseArgs(argv: string[]) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    return {
      command: "help" as const,
      values: new Map<string, string>(),
      multiValues: new Map<string, string[]>(),
      flags: new Set<string>(),
    };
  }
  const values = new Map<string, string>();
  const multiValues = new Map<string, string[]>();
  const flags = new Set<string>();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--require-evidence") {
      flags.add(arg);
    } else if (arg.startsWith("--")) {
      const value = rest[++i];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      values.set(arg, value);
      const list = multiValues.get(arg) ?? [];
      list.push(value);
      multiValues.set(arg, list);
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return { command, values, multiValues, flags };
}

function assertAllowedOptions(
  values: Map<string, string>,
  flags: Set<string>,
  allowedValues: readonly string[],
  allowedFlags: readonly string[],
) {
  for (const key of values.keys()) {
    if (!allowedValues.includes(key)) throw new Error(`Unknown option: ${key}`);
  }
  for (const flag of flags) {
    if (!allowedFlags.includes(flag)) throw new Error(`Unknown flag: ${flag}`);
  }
}

export async function runDesktopFixtureCli(
  argv: string[],
): Promise<{ exitCode: number; output: string }> {
  const { command, values, multiValues, flags } = parseArgs(argv);
  if (command === "help") {
    return { exitCode: 0, output: usage() };
  }

  if (command === "setup") {
    assertAllowedOptions(values, flags, ["--root", "--excalidraw-url"], []);
    const root = values.get("--root");
    if (!root) throw new Error("setup requires --root <abs-dir>");
    const manifest = await setupDesktopFixture({
      root,
      excalidrawUrl: values.get("--excalidraw-url"),
    });
    return { exitCode: 0, output: JSON.stringify(manifest, null, 2) };
  }

  if (command === "clean") {
    assertAllowedOptions(values, flags, ["--root"], []);
    const root = values.get("--root");
    if (!root) throw new Error("clean requires --root <abs-dir>");
    const result = await cleanDesktopFixture(root);
    return { exitCode: 0, output: JSON.stringify(result, null, 2) };
  }

  if (command === "snapshot") {
    assertAllowedOptions(values, flags, ["--dir", "--manifest"], []);
    const manifestArg = values.get("--manifest");
    let dirs = multiValues.get("--dir") ?? [];
    if (manifestArg) {
      if (dirs.length > 0) {
        throw new Error("snapshot takes either --dir or --manifest, not both");
      }
      const manifest = await readDesktopFixtureManifest(manifestArg);
      dirs = manifest.requiredWatchedDirectories ?? [];
      if (dirs.length === 0) {
        throw new Error("Manifest declares no requiredWatchedDirectories; use --dir");
      }
    }
    if (dirs.length === 0) {
      throw new Error("snapshot requires at least one --dir <abs-dir> or --manifest <abs-json>");
    }
    const snapshots = await Promise.all(dirs.map((dir) => snapshotDirectory(dir)));
    const payload = dirs.length === 1 ? snapshots[0]! : { version: 1, snapshots };
    const anyUnreadable = snapshots.some((snap) => snap.status !== "ok");
    return { exitCode: anyUnreadable ? 2 : 0, output: JSON.stringify(payload, null, 2) };
  }

  if (command === "score") {
    assertAllowedOptions(
      values,
      flags,
      ["--manifest", "--root", "--evidence", "--require-drawing", "--max-stop-drain-ms"],
      ["--require-evidence"],
    );
    const manifestPath = values.get("--manifest") ?? values.get("--root");
    if (!manifestPath) throw new Error("score requires --manifest <abs-json> or --root <abs-dir>");

    const rawReq = values.get("--require-drawing") ?? "excalidraw";
    if (!VALID_DRAWING_REQUIREMENTS.has(rawReq as DrawingRequirement)) {
      throw new Error(`Invalid --require-drawing: ${rawReq}`);
    }

    const rawDrain = values.get("--max-stop-drain-ms");
    let maxStopDrainMs: number | undefined;
    if (rawDrain !== undefined) {
      maxStopDrainMs = Number(rawDrain);
      if (!Number.isFinite(maxStopDrainMs) || maxStopDrainMs < 0) {
        throw new Error(`Invalid --max-stop-drain-ms: ${rawDrain}`);
      }
    }

    const score = await scoreDesktopFixture({
      manifestPath,
      evidencePath: values.get("--evidence"),
      requireDrawing: rawReq as DrawingRequirement,
      requireEvidence: flags.has("--require-evidence"),
      maxStopDrainMs,
    });
    return { exitCode: score.ok ? 0 : 1, output: JSON.stringify(score, null, 2) };
  }

  throw new Error(`Unknown command: ${command}`);
}

if (import.meta.main) {
  try {
    const result = await runDesktopFixtureCli(process.argv.slice(2));
    console.log(result.output);
    process.exitCode = result.exitCode;
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
