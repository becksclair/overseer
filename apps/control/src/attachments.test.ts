import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_VOICE_SETTINGS } from "@overseer/protocol";
import { AttachmentStore } from "./attachments.ts";
import { Ledger, type EventDraft } from "./ledger.ts";
import { startBoundSession } from "./test-support.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(threadId = "operator-1") {
  const root = mkdtempSync(join(tmpdir(), "overseer-attachments-test-"));
  roots.push(root);
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const epoch = startBoundSession(
    ledger,
    "session-1",
    "openai",
    "desktop",
    {
      voiceSessionId: "session-1",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: threadId,
      directory: "/project",
      agent: "overseer",
      providerId: "openai",
      modelId: "gpt-5.6-terra",
      variant: "low",
    },
    DEFAULT_VOICE_SETTINGS,
  );
  return { ledger, epoch, store: new AttachmentStore(join(root, "spool"), ledger) };
}

function body(value: Uint8Array) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(value);
      controller.close();
    },
  });
}

function task(epoch: number, attachmentIds: string[], commandId = "command-1") {
  return {
    protocolVersion: 1,
    sessionId: "session-1",
    provider: "openai",
    connectionEpoch: epoch,
    eventId: `${commandId}-event`,
    commandId,
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: "2026-08-01T12:00:00.000Z",
    type: "TaskSteer",
    taskId: `${commandId}-task`,
    payload: { instruction: "Read these", attachmentIds },
  };
}

function accepted(commandId: string): EventDraft {
  return {
    eventId: `${commandId}-accepted`,
    source: "operator",
    ingestionPolicy: "eligible",
    taskId: `${commandId}-task`,
    type: "TaskAccepted",
    payload: { title: "Read" },
  };
}

describe("daemon attachment spool", () => {
  test("imports thread-owned charts and media, serves byte ranges after restart, and removes them with the session", async () => {
    const threadId = "mcp:launch:" + "a".repeat(64);
    const { ledger, store } = setup(threadId);
    const base = roots.at(-1)!;
    const rootsForDisplay = { workspace: base, t3Attachments: base, generatedImages: base };
    const spool = new AttachmentStore(store.root, ledger, rootsForDisplay);
    const input = { sessionId: "session-1", threadId };
    const id = threadId.replaceAll(":", "-") + "-20ae9e7c-a9ea-4a0c-9262-5e346569b146-html";
    const chart = "<!doctype html><button>Chart</button>";
    writeFileSync(join(base, id + ".html"), chart);
    const html = await spool.importDisplayAsset({
      ...input,
      source: { type: "t3-attachment", id, mime: "text/html", title: "Chart" },
    });
    expect(html.kind).toBe("html");
    const htmlResponse = await spool.assetResponse(input.sessionId, html.id, null);
    const rendered = await htmlResponse.text();
    expect(rendered).toStartWith("<!doctype html><style data-overseer-theme>");
    expect(rendered).toContain("--background: var(--t3-thread-canvas)");
    expect(rendered).toContain("@media (prefers-color-scheme: dark)");
    expect(rendered).toEndWith("<button>Chart</button>");
    expect(Number(htmlResponse.headers.get("content-length"))).toBe(Buffer.byteLength(rendered));
    const tail = await spool.assetResponse(input.sessionId, html.id, "bytes=-22");
    expect(await tail.text()).toBe(rendered.slice(-22));
    const t3Id = id.replace("b146-html", "b147-html");
    writeFileSync(
      join(base, t3Id + ".html"),
      '<!doctype html><head><style id = "t3-theme">:root{--accent:#346bf1}</style><style>:root{--accent:orange}</style>',
    );
    const t3Page = await spool.importDisplayAsset({
      ...input,
      source: { type: "t3-attachment", id: t3Id, mime: "text/html", title: "Themed" },
    });
    const t3Rendered = await (await spool.assetResponse(input.sessionId, t3Page.id, null)).text();
    expect(t3Rendered).toStartWith(
      '<!doctype html><head><style id = "t3-theme">:root{--accent:#346bf1}</style><style data-overseer-theme>',
    );
    expect(t3Rendered).toEndWith("</style><style>:root{--accent:orange}</style>");
    expect(htmlResponse.headers.get("content-security-policy")).toContain("sandbox");
    const directory = join(base, ".overseer-media", input.threadId);
    mkdirSync(directory, { recursive: true });
    const wav = Buffer.from("RIFFabcdWAVEfmt test bytes");
    writeFileSync(join(directory, "sample.wav"), wav);
    const asset = await spool.importDisplayAsset({
      ...input,
      source: { type: "path", path: "sample.wav", title: "Clip" },
    });
    expect(asset.kind).toBe("audio");
    expect(
      await spool.importDisplayAsset({
        ...input,
        source: { type: "bytes", mime: "audio/wav", base64: wav.toString("base64"), title: "Clip" },
      }),
    ).toEqual(asset);
    const ogg = Buffer.from(
      "T2dnUwACAAAAAAAAAADp5VwQAAAAAEZWKxsBKoB0aGVvcmEDAgEAAgACAAAgAAAg",
      "base64",
    );
    const video = await spool.importDisplayAsset({
      ...input,
      source: { type: "bytes", mime: "video/ogg", base64: ogg.toString("base64"), title: "Demo" },
    });
    expect(video).toMatchObject({ kind: "video", mime: "video/ogg" });
    await expect(
      spool.importDisplayAsset({
        ...input,
        source: { type: "path", path: join(base, id + ".html"), title: "Outside" },
      }),
    ).rejects.toThrow("authorized output");
    await expect(
      spool.importDisplayAsset({
        ...input,
        source: {
          type: "t3-attachment",
          id: "different-" + id,
          title: "Other",
          mime: "text/html",
        },
      }),
    ).rejects.toThrow("another thread");
    await spool.close();
    await store.close();
    ledger.close();
    const reopened = new Ledger(join(base, "ledger.sqlite"));
    const durable = new AttachmentStore(store.root, reopened, rootsForDisplay);
    try {
      const ranged = await durable.assetResponse(input.sessionId, asset.id, "bytes=8-11");
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get("content-range")).toBe(`bytes 8-11/${wav.length}`);
      expect(await ranged.text()).toBe("WAVE");
      expect((await durable.assetResponse(input.sessionId, asset.id, "bytes=999999-")).status).toBe(
        416,
      );
      expect((await durable.assetResponse("other", asset.id, null)).status).toBe(404);
      reopened.database.query("DELETE FROM sessions WHERE session_id = ?").run(input.sessionId);
      expect((await durable.assetResponse(input.sessionId, asset.id, null)).status).toBe(404);
    } finally {
      await durable.close();
      reopened.close();
    }
  });

  test("normalizes Windows path separators before durable admission", async () => {
    const { ledger, epoch, store } = setup();
    const uploaded = await store.upload({
      sessionId: "session-1",
      ownerId: "desktop-client",
      epoch,
      filename: "folder\\notes.txt",
      body: body(new TextEncoder().encode("hello")),
    });
    expect(uploaded.filename).toBe("notes.txt");
    await store.close();
    ledger.close();
  });

  test("removes promoted bytes when the live connection fence expires during upload", async () => {
    const { ledger, epoch, store } = setup();
    await expect(
      store.upload({
        sessionId: "session-1",
        ownerId: "desktop-client",
        epoch,
        filename: "notes.txt",
        body: body(new TextEncoder().encode("hello")),
        assertLive: () => {
          throw new Error("Attachment fence is no longer active");
        },
      }),
    ).rejects.toThrow("Attachment fence is no longer active");
    expect(ledger.attachmentIds()).toHaveLength(0);
    await store.close();
    ledger.close();
  });

  test("streams, sniffs, atomically binds in order, and resolves verified bytes", async () => {
    const { ledger, epoch, store } = setup();
    const first = await store.upload({
      sessionId: "session-1",
      ownerId: "desktop-client",
      epoch,
      filename: "notes.ts",
      body: body(new TextEncoder().encode("export const answer = 42;")),
    });
    const second = await store.upload({
      sessionId: "session-1",
      ownerId: "desktop-client",
      epoch,
      filename: "pixel.png",
      body: body(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])),
    });
    const command = task(epoch, [second.id, first.id]);
    const committed = ledger.commitCommand(
      command,
      () => [accepted(command.commandId)],
      undefined,
      undefined,
      "desktop-client",
    );
    expect(committed.events[0]?.payload).toEqual({
      title: "Read",
      submission: { text: "Read these", attachments: [second, first] },
    });
    expect((await store.resolve(command.commandId)).map(({ id }) => id)).toEqual([
      second.id,
      first.id,
    ]);
    expect(
      ledger.commitCommand(command, () => [], undefined, undefined, "desktop-client").duplicate,
    ).toBe(true);
    await store.close();
    ledger.close();
  });

  test("rejects cross-owner admission and keeps the ready upload removable", async () => {
    const { ledger, epoch, store } = setup();
    const uploaded = await store.upload({
      sessionId: "session-1",
      ownerId: "desktop-client",
      epoch,
      filename: "notes.txt",
      body: body(new TextEncoder().encode("hello")),
    });
    expect(() =>
      ledger.commitCommand(
        task(epoch, [uploaded.id]),
        () => [accepted("command-1")],
        undefined,
        undefined,
        "other-client",
      ),
    ).toThrow("unauthorized");
    await store.remove(uploaded.id, "session-1", "desktop-client", epoch);
    expect(ledger.attachmentRecord(uploaded.id)).toBeUndefined();
    await store.close();
    ledger.close();
  });

  test("rejects unknown binary content and retains submitted media for chat replay", async () => {
    const { ledger, epoch, store } = setup();
    await expect(
      store.upload({
        sessionId: "session-1",
        ownerId: "desktop-client",
        epoch,
        filename: "binary.bin",
        body: body(new Uint8Array([0, 255, 0, 254])),
      }),
    ).rejects.toThrow("Unsupported attachment type");
    await expect(
      store.upload({
        sessionId: "session-1",
        ownerId: "desktop-client",
        epoch,
        filename: "photo.heic",
        body: body(Buffer.from("\0\0\0\x24ftypheic\0\0\0\0mif1MiPr", "latin1")),
      }),
    ).rejects.toThrow("Unsupported attachment type");
    const uploaded = await store.upload({
      sessionId: "session-1",
      ownerId: "desktop-client",
      epoch,
      filename: "notes.txt",
      body: body(new TextEncoder().encode("hello")),
    });
    const command = task(epoch, [uploaded.id]);
    ledger.commitCommand(
      command,
      () => [accepted(command.commandId)],
      undefined,
      undefined,
      "desktop-client",
    );
    ledger.appendTaskEvent(command.commandId, {
      eventId: "completed",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: { summary: "Done" },
    });
    const terminalAt = ledger.attachmentRecord(uploaded.id)?.terminalAt;
    expect(terminalAt).toBeNumber();
    await store.sweep(terminalAt! + 24 * 60 * 60 * 1_000 + 1);
    expect(ledger.attachmentRecord(uploaded.id)?.boundCommandId).toBe(command.commandId);
    await store.close();
    ledger.close();
  });
});
