import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { macWindowObservation } from "./mac-window-observation.ts";

let home: string;
let helper: string;
let client: string;
const target = { pid: 123, windowId: 456, bundleId: "org.example.Probe" };
const row = {
  pid: target.pid,
  id: target.windowId,
  bundleId: target.bundleId,
  ownerName: "Example",
  title: "Private title",
};

function executable(path: string, program: string) {
  writeFileSync(path, "#!/bin/sh\nset -eu\n" + program + "\n", { mode: 0o700 });
}

function show(windows: unknown[]) {
  executable(
    helper,
    `[ "$1" = list-windows ] && [ "$2" = --exclude-pid ] && [ "$3" = "${process.ppid}" ] || exit 1
[ "$4" = --denied-bundles ] && [ "$5" = "org.example.Denied" ] || exit 1
[ "$6" = --denied-titles ] && [ "$7" = "Blocked page" ] || exit 1
[ "$8" = --denied-domains ] && [ "$9" = "blocked.test" ] || exit 1
printf '%s' '${JSON.stringify(windows)}'`,
  );
}
const policy = {
  OVERSEER_SNAPSHOT_DENIED_BUNDLES: "org.example.Denied",
  OVERSEER_SNAPSHOT_DENIED_TITLES: "Blocked page",
  OVERSEER_SNAPSHOT_DENIED_DOMAINS: "blocked.test",
};
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "overseer-look-"));
  helper = join(home, "overseer-snapshot");
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  client = join(home, ".local/bin/sky-cua-client");
  executable(
    client,
    `[ "$#" = 1 ] || exit 1
if [ "$1" = doctor ]; then
  echo '{"readiness":{"can_capture_screen":true}}'
  exit 0
fi
[ "$1" = health ] || exit 1
echo '{"ok":true,"service_socket":"'$HOME'/.cache/sky-cua/service.sock"}'`,
  );
  show([row]);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

test("the native helper rechecks eligibility after capture and before delivery", async () => {
  let current = true;
  const png = new Uint8Array([4, 5]);
  const capture = macWindowObservation(policy, home, helper, async (socket, selected, signal) => {
    expect(socket).toBe(join(home, ".cache/sky-cua/service.sock"));
    expect(selected).toEqual(target);
    expect(signal.aborted).toBe(false);
    return png;
  })!;
  const result = await capture(target, new AbortController().signal, () => current);
  expect(result.png).toBe(png);
  expect(await result.verify()).toBe(true);
  show([{ ...row, title: "Another page" }]);
  expect(await result.verify()).toBe(false);
  show([row]);
  executable(client, `echo '{"readiness":{"can_capture_screen":false}}'`);
  expect(await result.verify()).toBe(false);
  executable(client, `echo '{"readiness":{"can_capture_screen":true}}'`);
  current = false;
  expect(await result.verify()).toBe(false);
});

test.each([
  "client",
  "socket",
  "pid",
  "id",
  "bundleId",
  "owner",
  "changed",
  "closed",
  "cancelled",
] as const)("the native helper refuses a changed or unverified window (%s)", async (kind) => {
  if (kind === "client") executable(client, "echo private-diagnostic >&2; exit 1");
  if (kind === "socket") executable(client, `echo '{"ok":true,"service_socket":"/elsewhere"}'`);
  if (kind === "pid" || kind === "id") show([{ ...row, [kind]: 1 }]);
  if (kind === "bundleId") show([{ ...row, bundleId: "org.example.Other" }]);
  const stop = new AbortController();
  const png = new Uint8Array([1, 2, 3]);
  let calls = 0;
  const capture = macWindowObservation(policy, home, helper, async () => {
    calls++;
    if (kind === "changed") show([{ ...row, title: "unexpected change" }]);
    if (kind === "closed") show([]);
    if (kind === "cancelled") stop.abort();
    return png;
  })!;
  const result = await capture(
    target,
    stop.signal,
    () => kind !== "owner" && !stop.signal.aborted,
  ).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(Error);
  expect((result as Error).message).toBe("Window observation unavailable");
  expect(calls).toBe(["changed", "closed", "cancelled"].includes(kind) ? 1 : 0);
  if (calls) expect([...png]).toEqual([0, 0, 0]);
});
