import { afterEach, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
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
  await mkdir(join(home, ".overseer"), { recursive: true });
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
    read(["OVERSEER_UPDATES_ORIGIN", "OVERSEER_UPDATES_SSH_HOST", "OVERSEER_UPDATES_REMOTE_ROOT"]),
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
  ["OVERSEER_ANDROID_GOOGLE_SERVICES_JSON", "google-services.json"],
])("rejects an unsafe %s value %s", (key, value) => {
  expect(read([key], { [key]: value }).error).toStartWith(`${key} in `);
});

function readOptional(keys: string[], env: Record<string, string> = {}) {
  const script = `import { readOptionalReleaseConfig } from ${JSON.stringify(module)};
try { console.log(JSON.stringify(readOptionalReleaseConfig(...${JSON.stringify(keys)}))); }
catch (error) { console.error(error.message); process.exit(1); }`;
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    env: { PATH: process.env.PATH ?? "", HOME: home, ...env },
  });
  return result.success
    ? { config: JSON.parse(result.stdout.toString()) }
    : { error: result.stderr.toString().trim() };
}

test("the second address of updates is optional, and an HTTPS base like the first", async () => {
  const key = "OVERSEER_PUBLIC_UPDATES_ORIGIN";
  expect(readOptional([key])).toEqual({ config: {} });

  await writeReleaseEnv(`${key}=https://downloads.example.test/overseer`);
  expect(readOptional([key])).toEqual({
    config: { [key]: "https://downloads.example.test/overseer" },
  });
  for (const wrong of ["http://downloads.example.test", "https://downloads.example.test/"])
    expect(readOptional([key], { [key]: wrong }).error).toStartWith(`${key} in `);
});

test("readOptionalReleaseConfig omits unset ARCore key, reads release.env, and validates format", async () => {
  expect(readOptional(["OVERSEER_ARCORE_API_KEY"])).toEqual({ config: {} });

  await writeReleaseEnv('OVERSEER_ARCORE_API_KEY="AIzaSyTestKey_1234567890abcd"\n');
  expect(readOptional(["OVERSEER_ARCORE_API_KEY"])).toEqual({
    config: { OVERSEER_ARCORE_API_KEY: "AIzaSyTestKey_1234567890abcd" },
  });

  expect(
    readOptional(["OVERSEER_ARCORE_API_KEY"], {
      OVERSEER_ARCORE_API_KEY: "AIzaSyOverride_0987654321wxyz",
    }),
  ).toEqual({
    config: { OVERSEER_ARCORE_API_KEY: "AIzaSyOverride_0987654321wxyz" },
  });

  expect(
    readOptional(["OVERSEER_ARCORE_API_KEY"], {
      OVERSEER_ARCORE_API_KEY: "   ",
    }),
  ).toEqual({
    config: { OVERSEER_ARCORE_API_KEY: "AIzaSyTestKey_1234567890abcd" },
  });

  await writeReleaseEnv('OVERSEER_ARCORE_API_KEY="   "\n');
  expect(readOptional(["OVERSEER_ARCORE_API_KEY"])).toEqual({ config: {} });

  const invalidEnvValue = "bad key with spaces";
  const invalidEnvError = readOptional(["OVERSEER_ARCORE_API_KEY"], {
    OVERSEER_ARCORE_API_KEY: invalidEnvValue,
  }).error;
  expect(invalidEnvError).toStartWith("OVERSEER_ARCORE_API_KEY in ");
  expect(invalidEnvError).not.toContain(invalidEnvValue);

  const tooShort = "a".repeat(15);
  const tooLong = "a".repeat(129);
  for (const badFileValue of [tooShort, tooLong, "secret_with_bad$char"]) {
    await writeReleaseEnv(`OVERSEER_ARCORE_API_KEY="${badFileValue}"\n`);
    const fileError = readOptional(["OVERSEER_ARCORE_API_KEY"]).error;
    expect(fileError).toStartWith("OVERSEER_ARCORE_API_KEY in ");
    expect(fileError).not.toContain(badFileValue);
  }
});

test("readOptionalReleaseConfig surfaces non-ENOENT read errors instead of treating them as unset", async () => {
  await mkdir(join(home, ".overseer", "release.env"), { recursive: true });
  const result = readOptional(["OVERSEER_ARCORE_API_KEY"]);
  expect(result.error).toBeDefined();
  const cli = runCli(["--optional", "OVERSEER_ARCORE_API_KEY"]);
  expect(cli.exitCode).toBe(1);
});

function runCli(args: string[], env: Record<string, string> = {}) {
  return Bun.spawnSync([process.execPath, "--no-env-file", "run", module, ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: home, ...env },
  });
}

test("CLI --optional exits 0 with empty stdout when unset, prints valid values, and rejects misuse", async () => {
  const empty = runCli(["--optional", "OVERSEER_ARCORE_API_KEY"]);
  expect(empty.exitCode).toBe(0);
  expect(empty.stdout.toString().trim()).toBe("");

  await writeReleaseEnv(
    'OVERSEER_ARCORE_API_KEY="AIzaSyCliKey_1234567890abcd"\nOVERSEER_ARCORE_IOS_API_KEY="AIzaSyIosKey_1234567890abcd"\n',
  );
  const present = runCli(["--optional", "OVERSEER_ARCORE_API_KEY"]);
  expect(present.exitCode).toBe(0);
  expect(present.stdout.toString().trim()).toBe("AIzaSyCliKey_1234567890abcd");

  const iosPresent = runCli(["--optional", "OVERSEER_ARCORE_IOS_API_KEY"]);
  expect(iosPresent.exitCode).toBe(0);
  expect(iosPresent.stdout.toString().trim()).toBe("AIzaSyIosKey_1234567890abcd");

  const invalidSecret = "not_valid_secret!";
  const invalid = runCli(["--optional", "OVERSEER_ARCORE_API_KEY"], {
    OVERSEER_ARCORE_API_KEY: invalidSecret,
  });
  expect(invalid.exitCode).toBe(1);
  expect(invalid.stderr.toString().trim()).toStartWith("OVERSEER_ARCORE_API_KEY in ");
  expect(invalid.stderr.toString()).not.toContain(invalidSecret);

  for (const badArgs of [
    ["--optional"],
    ["--optional", "OVERSEER_UPDATES_ORIGIN"],
    ["--optional", "OVERSEER_ARCORE_API_KEY", "extra"],
    ["OVERSEER_ARCORE_API_KEY"],
    ["OVERSEER_UPDATES_ORIGIN", "extra"],
  ]) {
    expect(runCli(badArgs).exitCode).toBe(2);
  }
});

test("readOptionalReleaseConfig validates optional Linux builder and signing keys", async () => {
  const ed = generateKeyPairSync("ed25519");
  const pubBase64 = (ed.publicKey.export({ format: "der", type: "spki" }) as Buffer).toString(
    "base64",
  );
  await writeReleaseEnv(
    [
      "OVERSEER_LINUX_BUILD_SSH_HOST=asgard",
      "OVERSEER_LINUX_BUILD_REPO=~/projects/overseer",
      "OVERSEER_LINUX_ARCH=x64",
      "OVERSEER_LINUX_SIGNING_KEY=~/.config/overseer/releases/linux-signing.pem",
      `OVERSEER_LINUX_SIGNING_PUBLIC_KEY=${pubBase64}`,
    ].join("\n"),
  );
  expect(
    readOptional([
      "OVERSEER_LINUX_BUILD_SSH_HOST",
      "OVERSEER_LINUX_BUILD_REPO",
      "OVERSEER_LINUX_ARCH",
      "OVERSEER_LINUX_SIGNING_KEY",
      "OVERSEER_LINUX_SIGNING_PUBLIC_KEY",
    ]),
  ).toEqual({
    config: {
      OVERSEER_LINUX_BUILD_SSH_HOST: "asgard",
      OVERSEER_LINUX_BUILD_REPO: "~/projects/overseer",
      OVERSEER_LINUX_ARCH: "x64",
      OVERSEER_LINUX_SIGNING_KEY: "~/.config/overseer/releases/linux-signing.pem",
      OVERSEER_LINUX_SIGNING_PUBLIC_KEY: pubBase64,
    },
  });

  expect(
    readOptional(["OVERSEER_LINUX_SIGNING_KEY"], {
      OVERSEER_LINUX_SIGNING_KEY: "/etc/overseer/linux-signing.pem",
    }),
  ).toEqual({
    config: { OVERSEER_LINUX_SIGNING_KEY: "/etc/overseer/linux-signing.pem" },
  });

  for (const [key, value] of [
    ["OVERSEER_LINUX_BUILD_SSH_HOST", "-oProxyCommand=sh"],
    ["OVERSEER_LINUX_BUILD_REPO", "~/projects/../etc"],
    ["OVERSEER_LINUX_BUILD_REPO", "relative/repo"],
    ["OVERSEER_LINUX_ARCH", "ppc64"],
    ["OVERSEER_LINUX_SIGNING_KEY", "relative/linux-signing.pem"],
    ["OVERSEER_LINUX_SIGNING_KEY", "~/.config/../etc/passwd"],
    ["OVERSEER_LINUX_SIGNING_KEY", "/tmp/./linux-signing.pem"],
    ["OVERSEER_LINUX_SIGNING_KEY", "/tmp/path with spaces/key.pem"],
    ["OVERSEER_LINUX_SIGNING_PUBLIC_KEY", "not!valid!base64"],
    ["OVERSEER_LINUX_SIGNING_PUBLIC_KEY", "abc"],
  ] as const) {
    expect(readOptional([key], { [key]: value }).error).toStartWith(`${key} in `);
  }
});
