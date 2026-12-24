/**
 * Places several calls at once, but only after the first of them works. A fault that every call
 * shares then costs one short call instead of the batch.
 *
 *   bun run voice:batch <calls.json> [-- <options for every call>]
 *
 * The file names each call and gives its own `voice:selftest` options:
 *   { "joe": ["--partner", "scene.md", "--partner-name", "Joe"], "mary": [...] }
 *
 * The first call works once both sides have been heard, or once it has ended well. Then the others
 * start. Exit code 1 means that a call failed or was not placed.
 */
import { mkdir, open, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BOTH_TALKING } from "./voice-selftest.ts";

const projectRoot = resolve(import.meta.dir, "..");
const AT_ONCE = 4;
const STOPS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export type Placed = {
  /** Resolves to true once the call works, or to false if it ends before that. */
  works: Promise<boolean>;
  done: Promise<boolean>;
};

export function parseCalls(value: unknown): [string, string[]][] {
  const calls = Object.entries((value ?? {}) as Record<string, string[]>);
  if (
    Array.isArray(value) ||
    !calls.length ||
    calls.some(
      ([label, options]) =>
        !/^[\w-]+$/u.test(label) ||
        !Array.isArray(options) ||
        options.some((option) => typeof option !== "string"),
    )
  )
    throw new Error('The file is { "<label>": ["--option", "value", ...], ... }');
  return calls;
}

/** The label of every call, with whether it went well. A call that was not placed is undefined. */
export async function placeBatch(
  calls: readonly [string, string[]][],
  place: (label: string, options: string[]) => Placed,
): Promise<Map<string, boolean | undefined>> {
  const results = new Map<string, boolean | undefined>(calls.map(([label]) => [label, undefined]));
  const [first, ...rest] = calls;
  if (!first) return results;
  const ahead = place(...first);
  const waiting = [...rest];
  const settle = async (label: string, call: Placed) => void results.set(label, await call.done);
  const lane = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift())
      await settle(next[0], place(...next));
  };
  if (await ahead.works)
    await Promise.all([
      // The first call takes a lane until it ends.
      settle(first[0], ahead).then(lane),
      ...Array.from({ length: AT_ONCE - 1 }, lane),
    ]);
  else await settle(first[0], ahead);
  return results;
}

/** Places the calls as processes of their own, and hangs them all up if it is stopped itself. */
export async function runBatch(
  calls: readonly [string, string[]][],
  command: (options: string[]) => string[],
  logs: string,
): Promise<Map<string, boolean | undefined>> {
  const running = new Set<Bun.Subprocess>();
  let stopped = false;
  const stop = () => {
    // A call that is told twice dies before it has hung up.
    if (stopped) return;
    stopped = true;
    for (const child of running) child.kill("SIGTERM");
  };
  const place = (label: string, options: string[]): Placed => {
    if (stopped) return { works: Promise.resolve(false), done: Promise.resolve(false) };
    const path = join(logs, `${label}.log`);
    const works = Promise.withResolvers<boolean>();
    const run = async () => {
      await using log = await open(path, "w", 0o600);
      if (stopped) return false;
      const child = Bun.spawn(command(options), {
        cwd: projectRoot,
        stdout: "pipe",
        stderr: log.fd,
        // Ctrl+C would otherwise reach a call twice, and cut its own hang-up short.
        detached: true,
      });
      running.add(child);
      const decoder = new TextDecoder();
      let output = "";
      for await (const chunk of child.stdout) {
        const text = decoder.decode(chunk, { stream: true });
        output += text;
        await log.write(text);
        if (output.includes(BOTH_TALKING)) works.resolve(true);
      }
      const good = (await child.exited) === 0;
      running.delete(child);
      works.resolve(good);
      const evidence = /^Evidence: (.*)$/mu.exec(output)?.[1];
      console.log(`${label}: ${good ? "done" : "FAILED"}. ${evidence ?? path}`);
      return good;
    };
    console.log(`${label}: calling`);
    const done = run()
      .catch((error: unknown) => {
        console.error(`${label}: ${String(error)}`);
        return false;
      })
      .finally(() => works.resolve(false));
    return { works: works.promise, done };
  };
  for (const signal of STOPS) process.on(signal, stop);
  try {
    return await placeBatch(calls, place);
  } finally {
    for (const signal of STOPS) process.off(signal, stop);
  }
}

if (import.meta.main) {
  const [file, separator, ...shared] = process.argv.slice(2);
  if (!file || (separator !== undefined && separator !== "--"))
    throw new Error("Usage: bun run voice:batch <calls.json> [-- <options for every call>]");
  const calls = parseCalls(JSON.parse(await readFile(file, "utf8")));
  const logs = join(
    projectRoot,
    ".overseer/voice-logs",
    new Date().toISOString().replace(/[:.]/gu, "-"),
  );
  await mkdir(logs, { recursive: true });
  const results = await runBatch(
    calls,
    (options) => ["bun", "scripts/voice-selftest.ts", ...options, ...shared],
    logs,
  );
  const left = [...results].filter(([, good]) => good === undefined).map(([label]) => label);
  if (left.length)
    console.error(`The first call never worked, so these were not placed: ${left.join(", ")}`);
  console.log(`Logs: ${logs}`);
  process.exit([...results.values()].every(Boolean) ? 0 : 1);
}
