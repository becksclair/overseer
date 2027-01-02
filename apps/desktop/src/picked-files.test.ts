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

test.each([403, 503])(
  "a file waits after %p, but not for ever on one connection",
  async (status) => {
    const { app, files } = start();
    const { uploadId } = files.add(WINDOW, path);
    const at = async (...seconds: number[]) => {
      const found: string[] = [];
      for (const second of seconds) {
        setSystemTime(Date.UTC(2030, 0, 1, 9) + second * 1_000);
        found.push((await files.upload(WINDOW, uploadId)).state);
      }
      return found.join(" ");
    };
    const reconnect = (connectionEpoch: number) =>
      (app.connection = { sessionId: "monday", connectionEpoch });
    app.refusal = { reason: "Not now", status };
    expect(await at(0, 0.5, 1.5, 3.5)).toBe("ready ready ready ready");

    // As the outbox tries it. Both a few answers and some time have to pass.
    reconnect(2);
    expect(await at(40, 40.5, 41.5, 43.5, 47.5, 55.5)).toBe("ready ready ready ready ready ready");
    expect(await at(71.5)).toBe("failed");
    expect(await files.upload(WINDOW, uploadId)).toMatchObject({ error: "Not now" });

    // It worked meanwhile, so the next time counts from its own beginning.
    app.refusal = undefined;
    expect(await at(100)).toBe("ready");
    app.refusal = { reason: "Not now", status };
    expect(await at(101, 101.5, 102.5)).toBe("ready ready ready");
    // An old failure does not use up the time of the next ones.
    expect(await at(140, 140.5, 141.5, 143.5)).toBe("ready ready ready ready");

    // Also when the outbox waits long each time, it ends.
    reconnect(3);
    expect(await at(200, 231, 262)).toBe("ready ready failed");

    // A clock that is set back in between takes nothing off.
    reconnect(4);
    expect(await at(4_000, 4_015, 415, 430)).toBe("ready ready ready failed");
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

test("the desktop shows progress and can send the same pick again after a dropped upload", async () => {
  const connection = { sessionId: "film", connectionEpoch: 1 };
  const percents: number[] = [];
  const files = createPickedFiles({
    connection: () => connection,
    async upload(_window, session, source, size, progress) {
      expect(source).toBe(path);
      progress(size / 2);
      if (session.connectionEpoch === 1) return { available: false, reason: "dropped" };
      progress(size);
      return {
        available: true,
        body: {
          attachment: {
            id: "sent",
            filename: "film.mp4",
            sizeBytes: size,
            mime: "video/mp4",
            sha256: "0".repeat(64),
          },
        },
      };
    },
  });
  const { uploadId } = files.add(WINDOW, path);
  const send = () => files.upload(WINDOW, uploadId, (file) => percents.push(file.percent!));
  expect((await send()).attachment).toBeUndefined();
  connection.connectionEpoch++;
  expect((await send()).attachment?.id).toBe("sent");
  expect(percents).toEqual([50, 50, 100]);
});
