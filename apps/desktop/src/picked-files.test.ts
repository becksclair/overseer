import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createPickedFiles, type UploadConnection } from "./picked-files.ts";

const WINDOW = 1;
let folder: string;
let path: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "picked-files-"));
  path = join(folder, "chart.pdf");
  await writeFile(path, "Four pages");
});
afterEach(async () => {
  setSystemTime();
  await rm(folder, { recursive: true });
});

function start() {
  const app = {
    connection: { sessionId: "monday", connectionEpoch: 1 } as UploadConnection | undefined,
    uploads: [] as string[],
    /** What the daemon does while it gets a file. */
    meanwhile: () => {},
    refusal: undefined as { reason: string; status?: number } | undefined,
  };
  const files = createPickedFiles({
    connection: () => app.connection,
    async upload(_windowId, { sessionId }, uploaded) {
      const filename = basename(uploaded);
      app.uploads.push(`${filename} to ${sessionId}`);
      app.meanwhile();
      if (app.refusal) return { available: false, ...app.refusal };
      const attachment = {
        id: `upload-${app.uploads.length}`,
        filename,
        mime: "application/pdf",
        sizeBytes: 10,
        sha256: "0".repeat(64),
      };
      return { available: true, body: { attachment } };
    },
  });
  return { app, files };
}

test("a picked file is uploaded again over another connection", async () => {
  const { app, files } = start();
  const picked = files.add(WINDOW, path);
  expect(picked).toEqual({
    uploadId: picked.uploadId,
    filename: "chart.pdf",
    state: "uploading",
  });
  expect(await files.upload(WINDOW, picked.uploadId)).toMatchObject({
    state: "ready",
    sizeBytes: 10,
    attachment: { id: "upload-1" },
    ...app.connection,
  });

  app.connection = { sessionId: "tuesday", connectionEpoch: 4 };
  expect(await files.upload(WINDOW, picked.uploadId)).toMatchObject({
    uploadId: picked.uploadId,
    state: "ready",
    attachment: { id: "upload-2" },
    ...app.connection,
  });
  expect(app.uploads).toEqual(["chart.pdf to monday", "chart.pdf to tuesday"]);
});

test("a file stays when the connection ends while it is uploaded, or before", async () => {
  const { app, files } = start();
  const { uploadId } = files.add(WINDOW, path);
  const kept = { uploadId, filename: "chart.pdf", sizeBytes: 10, state: "ready" as const };
  app.refusal = { reason: "The connection closed", status: 400 };
  app.meanwhile = () => (app.connection = undefined);
  expect(await files.upload(WINDOW, uploadId)).toEqual(kept);
  expect(await files.upload(WINDOW, uploadId)).toEqual(kept);
  expect(app.uploads).toHaveLength(1);
});

test("a file waits for as long as nobody answers", async () => {
  const { app, files } = start();
  const { uploadId } = files.add(WINDOW, path);
  app.refusal = { reason: "Nobody is there" };
  const kept = { uploadId, filename: "chart.pdf", sizeBytes: 10, state: "ready" as const };
  for (let tries = 0; tries < 10; tries++)
    expect(await files.upload(WINDOW, uploadId)).toEqual(kept);
});

const at = (seconds: number) => setSystemTime(new Date(Date.UTC(2030, 0, 1, 9, 0, seconds)));
test.each([403, 503])(
  "a file waits after %p, but not for ever on one connection",
  async (status) => {
    const { app, files } = start();
    const { uploadId } = files.add(WINDOW, path);
    const states = async (tries: number) => {
      const found: string[] = [];
      while (found.length < tries) found.push((await files.upload(WINDOW, uploadId)).state);
      return found;
    };
    app.refusal = { reason: "Not now", status };
    at(0);
    expect(await states(5)).toEqual(Array(5).fill("ready"));
    app.connection = { sessionId: "monday", connectionEpoch: 2 };
    at(40);
    expect(await states(1)).toEqual(["ready"]);
    // Both a few answers and some time have to pass.
    at(80);
    expect(await states(2)).toEqual(["ready", "failed"]);
    expect(await files.upload(WINDOW, uploadId)).toMatchObject({ error: "Not now" });

    app.refusal = undefined;
    expect((await files.upload(WINDOW, uploadId)).attachment).toBeDefined();
    // It worked meanwhile, so the next time counts from its own beginning.
    app.refusal = { reason: "Not now", status };
    at(200);
    expect(await states(5)).toEqual(Array(5).fill("ready"));
  },
);

test("a stored file still has the ID that it was picked with", () => {
  // A File turns its type into lower case, and the message keeps the ID there.
  const { uploadId } = start().files.add(WINDOW, path);
  expect(new File([], "chart.pdf", { type: uploadId }).type).toBe(uploadId);
});

test("a file that the daemon refuses or that cannot be read says so", async () => {
  const { app, files } = start();
  app.refusal = { reason: "Files of this kind do not work", status: 413 };
  const { uploadId } = files.add(WINDOW, path);
  expect(await files.upload(WINDOW, uploadId)).toMatchObject({
    state: "failed",
    error: app.refusal.reason,
  });

  await chmod(path, 0o000);
  expect(await files.upload(WINDOW, uploadId)).toMatchObject({
    state: "failed",
    error: expect.stringContaining("permission denied"),
  });
  expect(app.uploads).toHaveLength(1);
});

test("a file that is gone, or that another window picked, is missing", async () => {
  const { app, files } = start();
  const { uploadId } = files.add(WINDOW, path);
  expect(await files.upload(WINDOW + 1, uploadId)).toEqual({
    uploadId,
    filename: "",
    state: "missing",
  });
  await rm(path);
  expect(await files.upload(WINDOW, uploadId)).toEqual({
    uploadId,
    filename: "chart.pdf",
    state: "missing",
  });
  expect(app.uploads).toEqual([]);
});
