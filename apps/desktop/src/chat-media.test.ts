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
      pull: (controller) => controller.error(new Error("Connection lost")),
    });
    await expect(saveChatMedia(async () => png("", 404), media, folder)).rejects.toThrow(
      "The file is not available (HTTP 404).",
    );
    await expect(saveChatMedia(async () => png(broken), media, folder)).rejects.toThrow(
      "Connection lost",
    );
    await expect(
      saveChatMedia(() => Promise.reject(new Error("net::ERR_FAILED")), media, folder),
    ).rejects.toThrow("Check the connection");
    expect(await readdir(folder)).toEqual([]);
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
