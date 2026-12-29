import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { copyForSharing, isChatMedia, saveChatMedia } from "./chat-media.ts";

const media = { url: "overseer-asset://session/s/a", title: "Florence" };
const png = (body: BodyInit | null, status = 200) =>
  new Response(body, { status, headers: { "content-type": "image/png" } });

async function inFolder(use: (folder: string) => Promise<void>) {
  const folder = await mkdtemp(path.join(tmpdir(), "chat-media-"));
  try {
    await use(folder);
  } finally {
    await rm(folder, { recursive: true });
  }
}

test("saving twice keeps both files, with their exact bytes", () =>
  inFolder(async (folder) => {
    const bodies = ["one", "two"];
    const read = async () => png(bodies.shift()!);
    expect(path.basename(await saveChatMedia(read, media, folder))).toBe("Florence.png");
    expect(path.basename(await saveChatMedia(read, media, folder))).toBe("Florence (1).png");
    expect(await readFile(path.join(folder, "Florence.png"), "utf8")).toBe("one");
    expect(await readFile(path.join(folder, "Florence (1).png"), "utf8")).toBe("two");
  }));

test("a file that is gone or breaks off leaves nothing behind", () =>
  inFolder(async (folder) => {
    const broken = new ReadableStream({
      start: (controller) => controller.enqueue(new Uint8Array(4)),
      pull: (controller) => controller.error(new Error("net::ERR_CONNECTION_RESET")),
    });
    await expect(saveChatMedia(async () => png("", 404), media, folder)).rejects.toThrow(
      "The file is not available (HTTP 404).",
    );
    await expect(saveChatMedia(async () => png(broken), media, folder)).rejects.toThrow(
      "Check the connection",
    );
    await expect(
      saveChatMedia(() => Promise.reject(new Error("net::ERR_FAILED")), media, folder),
    ).rejects.toThrow("Check the connection");
    expect(await readdir(folder)).toEqual([]);
  }));

test("an answer that is not the whole file is not saved", () =>
  inFolder(async (folder) => {
    const answer = (body: string, headers: Record<string, string>, status = 200) =>
      saveChatMedia(async () => new Response(body, { status, headers }), media, folder);
    const type = { "content-type": "image/jpeg" };
    await expect(answer("part", type, 206)).rejects.toThrow("HTTP 206");
    await expect(answer("", type)).rejects.toThrow("The file is empty.");
    await expect(answer("part", { ...type, "content-length": "9" })).rejects.toThrow(
      "not complete",
    );
    await expect(
      answer("<p>Sign in", { "content-type": "text/html; charset=utf-8" }),
    ).rejects.toThrow("a web page");
    expect(await readdir(folder)).toEqual([]);
  }));

test("a type that is unusual or missing, or a compressed answer, is saved all the same", () =>
  inFolder(async (folder) => {
    const answers: Record<string, string>[] = [
      { "content-type": "image/x-odd", "content-length": "5" },
      { "content-type": "application/octet-stream" },
      {},
      { "content-type": "image/png", "content-encoding": "gzip", "content-length": "3" },
    ];
    for (const headers of answers) {
      const body = new Blob(["whole"]).stream();
      const file = await saveChatMedia(async () => new Response(body, { headers }), media, folder);
      expect(await readFile(file, "utf8")).toBe("whole");
    }
  }));

test("another app gets a real file with the name of the picture", () =>
  inFolder(async (folder) => {
    const file = await copyForSharing(async () => png("one"), media, folder);
    expect(path.basename(file)).toBe("Florence.png");
    expect(await readFile(file, "utf8")).toBe("one");
  }));

test("the page can ask only for files of the chat, the web and its own drawings", () => {
  for (const url of [media.url, "https://example.org/a.png", "data:image/png;base64,AA=="])
    expect(isChatMedia({ url, title: "" })).toBe(true);
  for (const url of ["file:///etc/passwd", "http://127.0.0.1/", "data:text/html,x", 4])
    expect(isChatMedia({ url, title: "" })).toBe(false);
  expect(isChatMedia(null)).toBe(false);
});
