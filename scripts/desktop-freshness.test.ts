import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDesktop } from "./desktop-freshness.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function checkout() {
  const root = mkdtempSync(join(tmpdir(), "desktop-freshness-"));
  roots.push(root);
  for (const folder of ["apps/desktop/src", "packages/protocol/src", "vendor/clickthrough/src"])
    mkdirSync(join(root, folder), { recursive: true });
  const builds: string[] = [];
  const write = (file: string, text: string) => writeFileSync(join(root, file), text);
  write("apps/desktop/src/main.ts", "one");
  write("packages/protocol/src/index.ts", "one");
  const build = () => {
    mkdirSync(join(root, "apps/desktop/dist"), { recursive: true });
    builds.push("built");
  };
  return { root, write, builds, build };
}

test("builds once, then again only after a source or a shared package changed", () => {
  const { root, write, builds, build } = checkout();
  expect(freshDesktop({ root, build })).toBe("built");
  expect(freshDesktop({ root, build })).toBe("reused");
  write("apps/desktop/src/main.test.ts", "a test is not in the app");
  expect(freshDesktop({ root, build })).toBe("reused");
  write("packages/protocol/src/index.ts", "two");
  expect(freshDesktop({ root, build })).toBe("built");
  write("vendor/clickthrough/src/index.ts", "one");
  expect(freshDesktop({ root, build })).toBe("built");
  expect(builds).toHaveLength(3);
});

test("a run that may not build refuses an outdated app and takes a current one", () => {
  const { root, write, build } = checkout();
  expect(() => freshDesktop({ root, build, reuseOnly: true })).toThrow("no call was placed");
  freshDesktop({ root, build });
  expect(freshDesktop({ root, build, reuseOnly: true })).toBe("reused");
  write("apps/desktop/src/main.ts", "two");
  expect(() => freshDesktop({ root, build, reuseOnly: true })).toThrow("no call was placed");
});

const broken = () => {
  throw new Error("Desktop build failed");
};

test("a build that failed does not count", () => {
  const { root, build } = checkout();
  expect(() => freshDesktop({ root, build: broken })).toThrow("Desktop build failed");
  expect(freshDesktop({ root, build })).toBe("built");
});
