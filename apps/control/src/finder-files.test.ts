import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openFinderFiles } from "./finder-files.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const mac = test.skipIf(process.platform !== "darwin");
function folder() {
  const path = mkdtempSync(join(realpathSync(tmpdir()), "file-bridge-"));
  roots.push(path);
  const { dev, ino } = statSync(path, { bigint: true });
  const identity = { path, dev: String(dev), ino: String(ino) };
  const script = join(path, ".finder-fixture");
  const owner = new AbortController();
  const run = {
    mode: "on" as const,
    signal: owner.signal,
    ready: async () => true,
    dispatchable: () => true,
  };
  function result(data: unknown) {
    writeFileSync(
      script,
      `#!/bin/sh
set -eu
test "$1" = finder-folder && test "$2" = --denied-bundles && test "$3" = com.example
test "$4" = --denied-titles && test "$5" = Confidential
test -z "\${PRIVATE_CONTEXT:-}" || exit 3
printf '%s' '${JSON.stringify(data)}'
`,
      { mode: 0o700 },
    );
  }
  const env = {
    PRIVATE_CONTEXT: "private",
    OVERSEER_SNAPSHOT_DENIED_BUNDLES: "com.example",
    OVERSEER_SNAPSHOT_DENIED_TITLES: "Confidential",
  };
  result(identity);
  return { owner, env, identity, script, run, result };
}

mac("the Finder bridge accepts only the native identity and retires it at grant end", async () => {
  const { owner, script, env, run, identity } = folder();
  writeFileSync(join(identity.path, "source.txt"), "synthetic");
  const files = await openFinderFiles(env, run, script);
  expect(files).toBeDefined();
  const grant = {
    signal: new AbortController().signal,
    isCurrent: () => true,
    toolCallId: "lookup",
    input: { ready: async () => true, dispatchable: () => true, speechEpoch: () => 0 },
  };
  const response = await files!.invoke("desktop_list_folder", {}, grant);
  expect(response).toMatchObject({ kind: "entries", entries: [{ name: "source.txt" }] });
  expect(JSON.stringify(response)).not.toContain(identity.path);
  owner.abort();
  expect(await files!.invoke("desktop_list_folder", {}, grant)).toMatchObject({
    kind: "cancelled",
  });
});

mac(
  "an interruption while reading the Finder identity can resume only the same grant",
  async () => {
    const { owner, script, env, run } = folder();
    const hold = Promise.withResolvers<boolean>();
    let awake = true;
    const waiting = Promise.withResolvers<void>();
    const request = openFinderFiles(
      env,
      {
        ...run,
        dispatchable: () => awake,
        ready: () => {
          waiting.resolve();
          return hold.promise;
        },
      },
      script,
    );
    awake = false;
    expect(
      await Promise.race([request.then(() => "early"), waiting.promise.then(() => "held")]),
    ).toBe("held");
    awake = true;
    hold.resolve(true);
    const files = await request;
    expect(files).toBeDefined();
    owner.abort();
  },
);

mac("no file driver for an ungranted, stale, malformed or unavailable Finder anchor", async () => {
  const { owner, script, env, run, result, identity } = folder();
  expect(await openFinderFiles(env, { ...run, mode: "read" }, script)).toBeUndefined();
  expect(await openFinderFiles(env, { ...run, dispatchable: () => false }, script)).toBeUndefined();
  for (const payload of [
    { ...identity, ino: "0" },
    { ...identity, dev: "0" },
    { ...identity, extra: "value" },
    { path: identity.path },
    { status: "unavailable" },
  ]) {
    result(payload);
    expect(await openFinderFiles(env, run, script)).toBeUndefined();
  }
  result(identity);
  let live = true;
  const opening = openFinderFiles(env, { ...run, dispatchable: () => live }, script);
  live = false;
  expect(await opening).toBeUndefined();
  owner.abort();
  expect(await openFinderFiles(env, run, script)).toBeUndefined();
});
