import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_CONTROL_PORT, resolveControlToken } from "./control-token.ts";

/** Resolve and publish, as the daemon does once its listener is bound. */
async function start(options: Parameters<typeof resolveControlToken>[0]) {
  const resolved = await resolveControlToken(options);
  await resolved.publish();
  return resolved.token;
}

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
function tokenPath() {
  const directory = mkdtempSync(join(tmpdir(), "overseer-control-token-"));
  directories.push(directory);
  return join(directory, "nested", "control-token");
}

describe("control token", () => {
  test("creates an owner-only token once and reuses it", async () => {
    const path = tokenPath();
    const options = { environmentToken: undefined, port: DEFAULT_CONTROL_PORT, path };
    const token = await start(options);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await start(options)).toBe(token);
  });

  test("the default-port daemon publishes an explicit token for the desktop app", async () => {
    const path = tokenPath();
    await start({ environmentToken: undefined, port: DEFAULT_CONTROL_PORT, path });
    expect(
      await start({
        environmentToken: "dev-token",
        port: DEFAULT_CONTROL_PORT,
        path,
      }),
    ).toBe("dev-token");
    expect((await readFile(path, "utf8")).trim()).toBe("dev-token");
  });

  test("a worktree daemon on another port leaves the shared file alone", async () => {
    const path = tokenPath();
    const shared = await start({
      environmentToken: undefined,
      port: DEFAULT_CONTROL_PORT,
      path,
    });
    const worktreePath = join(dirname(path), "control-token-18787");
    expect(await start({ environmentToken: "worktree", port: 18787, path: worktreePath })).toBe(
      "worktree",
    );
    expect((await readFile(path, "utf8")).trim()).toBe(shared);
    expect((await readFile(worktreePath, "utf8")).trim()).toBe("worktree");
  });

  test("seeds a custom listener's first token from the legacy shared credential", async () => {
    const legacyPath = tokenPath();
    const legacy = await start({
      environmentToken: undefined,
      port: DEFAULT_CONTROL_PORT,
      path: legacyPath,
    });
    const path = join(dirname(legacyPath), "control-token-18787");
    expect(await start({ environmentToken: undefined, port: 18787, path })).toBe(legacy);
    expect((await readFile(path, "utf8")).trim()).toBe(legacy);
    expect((await readFile(legacyPath, "utf8")).trim()).toBe(legacy);
  });

  test("tightens an existing token file's permissions", async () => {
    const path = tokenPath();
    await start({ environmentToken: undefined, port: DEFAULT_CONTROL_PORT, path });
    writeFileSync(path, "loose-token\n", { mode: 0o644 });
    expect(await start({ environmentToken: "worktree", port: 18787, path })).toBe("worktree");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("a daemon that never binds does not replace the serving daemon's token", async () => {
    const path = tokenPath();
    const serving = await start({ environmentToken: undefined, port: DEFAULT_CONTROL_PORT, path });
    // Resolved but never published: the second daemon failed to bind the port.
    await resolveControlToken({ environmentToken: "other", port: DEFAULT_CONTROL_PORT, path });
    expect((await readFile(path, "utf8")).trim()).toBe(serving);
  });
});
