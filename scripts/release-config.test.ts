import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const module = join(import.meta.dir, "release-config.ts");
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "overseer-release-config-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function writeReleaseEnv(text: string) {
  await mkdir(join(home, ".overseer"));
  await writeFile(join(home, ".overseer", "release.env"), text);
}

/** Bun resolves the home directory at startup, so each read runs in a process with its own HOME. */
function read(keys: string[], env: Record<string, string> = {}) {
  const script = `import { readReleaseConfig } from ${JSON.stringify(module)};
try { console.log(JSON.stringify(readReleaseConfig(...${JSON.stringify(keys)}))); }
catch (error) { console.error(error.message); process.exit(1); }`;
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    env: { PATH: process.env.PATH ?? "", HOME: home, ...env },
  });
  return result.success
    ? { config: JSON.parse(result.stdout.toString()) }
    : { error: result.stderr.toString().trim() };
}

test("reads every key from the release file and drops a trailing slash", async () => {
  await writeReleaseEnv(
    [
      "OVERSEER_UPDATES_ORIGIN=https://updates.example.test/overseer/updates/",
      "OVERSEER_UPDATES_SSH_HOST=release-host",
      'OVERSEER_UPDATES_REMOTE_ROOT="/srv/example/overseer-updates"',
    ].join("\n"),
  );

  expect(
    read([
      "OVERSEER_UPDATES_ORIGIN",
      "OVERSEER_UPDATES_SSH_HOST",
      "OVERSEER_UPDATES_REMOTE_ROOT",
    ]),
  ).toEqual({
    config: {
      OVERSEER_UPDATES_ORIGIN: "https://updates.example.test/overseer/updates",
      OVERSEER_UPDATES_SSH_HOST: "release-host",
      OVERSEER_UPDATES_REMOTE_ROOT: "/srv/example/overseer-updates",
    },
  });
});

test("lets the process environment override the file", async () => {
  await writeReleaseEnv("OVERSEER_UPDATES_ORIGIN=https://file.example.test/updates\n");

  expect(
    read(["OVERSEER_UPDATES_ORIGIN"], {
      OVERSEER_UPDATES_ORIGIN: "https://env.example.test/updates",
    }),
  ).toEqual({ config: { OVERSEER_UPDATES_ORIGIN: "https://env.example.test/updates" } });
});

test("names the file and the key when a value is missing", () => {
  const releaseEnv = join(home, ".overseer", "release.env");

  expect(read(["OVERSEER_UPDATES_ORIGIN"])).toEqual({
    error: `OVERSEER_UPDATES_ORIGIN is required: set it in ${releaseEnv} or the environment`,
  });
});

test.each([
  ["OVERSEER_UPDATES_ORIGIN", "http://plain.example.test/updates"],
  ["OVERSEER_UPDATES_ORIGIN", "https://example.test/updates?channel=beta"],
  ["OVERSEER_UPDATES_SSH_HOST", "-oProxyCommand=sh"],
  ["OVERSEER_UPDATES_SSH_HOST", "host name"],
  ["OVERSEER_UPDATES_REMOTE_ROOT", "relative/updates"],
  ["OVERSEER_UPDATES_REMOTE_ROOT", "/srv/../etc"],
])("rejects an unsafe %s value %s", (key, value) => {
  expect(read([key], { [key]: value }).error).toStartWith(`${key} in `);
});
