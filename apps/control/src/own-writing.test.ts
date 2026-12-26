import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { createControlService } from "./service.ts";

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of closers.splice(0).toReversed()) await close();
});

function openLedger() {
  const dir = mkdtempSync(join(tmpdir(), "overseer-own-writing-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ledger.sqlite");
  const ledger = new Ledger(path);
  closers.push(() => ledger.close());
  return { ledger, path };
}

test("is on in a ledger from before the setting, and a choice survives a restart", () => {
  const { ledger, path } = openLedger();
  ledger.database.run("DROP TABLE own_writing");
  const upgraded = new Ledger(path);
  expect(upgraded.ownWriting()).toEqual({ revision: 1, enabled: true });
  upgraded.setOwnWriting(1, false);
  upgraded.close();

  const reopened = new Ledger(path);
  closers.push(() => reopened.close());
  expect(reopened.ownWriting()).toEqual({ revision: 2, enabled: false });
});

test("is one choice for the Mac and the phone, and an outdated one changes nothing", async () => {
  const { ledger } = openLedger();
  let changes = 0;
  const service = createControlService({
    port: 0,
    ledger,
    authenticate: (request) => {
      const value = request.headers.get("authorization");
      if (value === "Bearer admin") return { kind: "admin" };
      return value === "Bearer device" ? { kind: "device", deviceId: "phone-1" } : false;
    },
    onOwnWritingChanged: () => (changes += 1),
  });
  closers.push(() => service.close());
  const send = async (who: string, body?: unknown, method = body ? "PUT" : "GET") => {
    const response = await fetch(`http://127.0.0.1:${service.port}/v1/settings/own-writing`, {
      method,
      headers: { Authorization: `Bearer ${who}`, "Content-Type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return [response.status, await response.json()];
  };

  expect((await send("nobody"))[0]).toBe(401);
  expect(await send("admin")).toEqual([200, { revision: 1, enabled: true }]);
  expect(await send("device", { expectedRevision: 1, enabled: false })).toEqual([
    200,
    { revision: 2, enabled: false },
  ]);
  expect(await send("admin")).toEqual([200, { revision: 2, enabled: false }]);
  expect(changes).toBe(1);

  expect(await send("admin", { expectedRevision: 1, enabled: true })).toMatchObject([
    409,
    { error: { code: "revision_conflict" }, current: { revision: 2, enabled: false } },
  ]);
  for (const body of [{ enabled: true }, { expectedRevision: 2, enabled: "yes" }])
    expect((await send("admin", body))[0]).toBe(400);
  expect((await send("admin", undefined, "DELETE"))[0]).toBe(405);
  expect(changes).toBe(1);
});
