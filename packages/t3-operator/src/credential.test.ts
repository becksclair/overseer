import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { t3AccessToken } from "./credential.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

async function writeCredential(path: string, accessToken: string) {
  const staging = `${path}.tmp`;
  await writeFile(
    staging,
    JSON.stringify({
      origin: "http://127.0.0.1:3773",
      clientId: "client",
      accessToken,
      expiresAt: Date.now() + 60_000,
    }),
  );
  await rename(staging, path);
}

test("a running daemon picks up a re-sign-in without restarting", async () => {
  const directory = mkdtempSync(join(tmpdir(), "overseer-t3-credential-"));
  directories.push(directory);
  const path = join(directory, "t3.json");
  await writeCredential(path, "revoked-token");
  const token = t3AccessToken(path);
  expect(await token()).toBe("revoked-token");
  await Bun.sleep(5);
  await writeCredential(path, "fresh-token");
  expect(await token()).toBe("fresh-token");
});
