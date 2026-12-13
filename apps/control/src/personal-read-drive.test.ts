import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { googleDriveReadToolName } from "./google-drive-read.ts";
import { configureGoogleDriveRead } from "./personal-read-startup.ts";

const grant = {
  clientId: "fixture-client.apps.googleusercontent.com",
  clientSecret: "fixture-drive-secret",
  refreshToken: "1//fixture-drive-refresh",
  fileId: "fixture-doc",
};
const scope = "https://www.googleapis.com/auth/drive.file";
const modifiedTime = "2026-12-01T04:30:01Z";
const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "overseer-drive-"));
  directories.push(dir);
  const path = join(dir, "drive.json");
  const env = { OVERSEER_GOOGLE_DRIVE_READ_CONFIG: path };
  const select = (config = grant) => {
    writeFileSync(path + ".new", JSON.stringify(config), { mode: 0o600 });
    renameSync(path + ".new", path);
  };
  select();
  const requests: string[] = [];
  const state = { scope, repickOn: "", rejected: false };
  const drive = configureGoogleDriveRead(env, {
    async fetch(url, init) {
      requests.push(`${init.method} ${url}`);
      if (state.repickOn === init.method) select();
      if (init.method === "POST")
        return Response.json({
          access_token: "fixture-access",
          token_type: "Bearer",
          scope: state.scope,
          expires_in: 3600,
        });
      if (state.rejected) return new Response(null, { status: 401 });
      return Response.json({
        id: grant.fileId,
        mimeType: "application/vnd.google-apps.document",
        trashed: false,
        modifiedTime,
      });
    },
  })!;
  const bind = (id: string) =>
    drive.bind(
      {
        sessionId: "session",
        taskId: id,
        dispatchId: id,
        threadGeneration: 1,
        contextEpoch: 1,
        connectionEpoch: 1,
        ownerId: "desktop",
      },
      () => true,
    );
  return { bind, requests, state, env, dir, select };
}

const call = (binding: OperatorToolBinding) =>
  binding.invoke(googleDriveReadToolName, {}, { toolCallId: "read" });

test("the configured Doc gets one attempt per dispatch, even with multiple live bindings", async () => {
  const { bind, requests, state } = fixture();
  const expected = { kind: "untrusted", source: "google-drive", data: { modifiedTime } };
  const first = bind("a")!;
  const also = bind("a")!;
  const reading = call(first);
  expect(await call(also)).toMatchObject({ kind: "denied" });
  expect(await reading).toEqual(expected);
  expect(bind("a")).toBeUndefined();
  const token = "POST https://oauth2.googleapis.com/token";
  const doc =
    "GET https://www.googleapis.com/drive/v3/files/fixture-doc?fields=id%2CmimeType%2Ctrashed%2CmodifiedTime";
  expect(requests).toEqual([token, doc]);
  state.rejected = true;
  expect(await call(bind("b")!)).toMatchObject({ kind: "unavailable" });
  state.rejected = false;
  expect(await call(bind("c")!)).toEqual(expected);
  expect(requests).toEqual([token, doc, doc, token, doc]);
});

test("a full Drive scope, a second scope or a shared grant cannot authorize the Doc", async () => {
  const { bind, requests, state, env, dir, select } = fixture();
  for (const extra of ["https://www.googleapis.com/auth/drive", scope + " email"]) {
    state.scope = extra;
    expect(await call(bind(extra)!)).toMatchObject({ kind: "unavailable" });
  }
  expect(requests).toEqual(Array(2).fill("POST https://oauth2.googleapis.com/token"));
  const other = join(dir, "calendar.json");
  writeFileSync(other, JSON.stringify({ refreshToken: grant.refreshToken }), { mode: 0o600 });
  expect(() =>
    configureGoogleDriveRead({ ...env, OVERSEER_GOOGLE_CALENDAR_READ_CONFIG: other }),
  ).toThrow("OVERSEER_GOOGLE_DRIVE_READ_CONFIG");
  select({ ...grant, fileId: "../other" });
  expect(() => configureGoogleDriveRead(env)).toThrow("invalid settings");
});

test.each(["POST", "GET"])(
  "repicking even the same Doc during %s revokes delivery until restart",
  async (method) => {
    const { bind, requests, state } = fixture();
    state.repickOn = method;
    expect(await call(bind("a")!)).toMatchObject({ kind: "denied" });
    expect(requests).toHaveLength(method === "POST" ? 1 : 2);
    expect(bind("b")).toBeUndefined();
  },
);
