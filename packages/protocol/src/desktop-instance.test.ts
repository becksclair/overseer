import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loginFolder, publishDesktopInstance, readDesktopInstance } from "./desktop-instance.ts";

test("an app finds the daemon that has its token, and the last one to start", async () => {
  const folder = mkdtempSync(join(tmpdir(), "overseer-login-"));
  try {
    await publishDesktopInstance("first", "token", folder);
    await publishDesktopInstance("other", "other-token", folder);
    expect(readDesktopInstance("token", folder)).toBe("first");
    expect(readDesktopInstance("other-token", folder)).toBe("other");
    expect(readDesktopInstance("unknown-token", folder)).toBeUndefined();

    const names = readdirSync(join(folder, "overseer"));
    expect(names.join()).not.toContain("token");
    for (const name of names) expect(statSync(join(folder, "overseer", name)).mode & 0o077).toBe(0);

    await publishDesktopInstance("next", "token", folder);
    expect(readDesktopInstance("token", folder)).toBe("next");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

const mac = () => "/var/folders/ab/T/";

test("the folder is the login's own, also for a service that knows less of it", () => {
  const app = { TMPDIR: "/private/var/folders/ab/T/", XDG_RUNTIME_DIR: "/run/user/1000" };
  expect(loginFolder("darwin", app, mac)).toBe("/var/folders/ab/T/");
  expect(loginFolder("darwin", {}, mac)).toBe("/var/folders/ab/T/");
  expect(loginFolder("linux", app)).toBe("/run/user/1000");

  // Never a folder that everybody can write.
  expect(loginFolder("linux", {})).toBeUndefined();
  expect(
    loginFolder("darwin", {}, () => {
      throw new Error("no getconf");
    }),
  ).toBeUndefined();
});
