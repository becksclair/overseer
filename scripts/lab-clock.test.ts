import { expect, test } from "bun:test";
import { join } from "node:path";

// In a process of its own, because the shift replaces that process's `Date`.
test("a preloaded offset moves the date and leaves a given one alone", async () => {
  const offset = -400 * 24 * 60 * 60_000;
  const before = Date.now();
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      join(import.meta.dir, "lab-clock.ts"),
      "-e",
      "console.log(JSON.stringify([Date.now(), new Date().getTime(), new Date(0).getTime(), Date.parse('1970-01-02')]))",
    ],
    { env: { ...process.env, OVERSEER_LAB_CLOCK_OFFSET_MS: String(offset) } },
  );
  const [now, made, given, parsed] = (await new Response(child.stdout).json()) as number[];
  const after = Date.now();
  expect(now).toBeGreaterThanOrEqual(before + offset);
  expect(made).toBeLessThanOrEqual(after + offset);
  expect(made).toBeGreaterThanOrEqual(now!);
  expect([given, parsed]).toEqual([0, 86_400_000]);
});
