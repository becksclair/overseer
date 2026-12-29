import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishDesktopInstance, readDesktopInstance } from "./desktop-instance.ts";

test.skipIf(!["darwin", "linux"].includes(process.platform))(
  "an app finds the daemon that has its token, and the last one to start",
  async () => {
    const folder = mkdtempSync(join(tmpdir(), "overseer-login-"));
    const login = { XDG_RUNTIME_DIR: folder, TMPDIR: folder };
    try {
      await publishDesktopInstance("first", "token", login);
      await publishDesktopInstance("other", "other-token", login);
      expect(readDesktopInstance("token", login)).toBe("first");
      expect(readDesktopInstance("other-token", login)).toBe("other");
      expect(readDesktopInstance("unknown-token", login)).toBeUndefined();

      const names = readdirSync(join(folder, "overseer"));
      expect(names.join()).not.toContain("token");
      for (const name of names)
        expect(statSync(join(folder, "overseer", name)).mode & 0o077).toBe(0);

      await publishDesktopInstance("next", "token", login);
      expect(readDesktopInstance("token", login)).toBe("next");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
);
