import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DEFAULT_VOICE_SETTINGS } from "@overseer/protocol";
import { DisplayImages } from "./display-images.ts";
import { png } from "./png-fixture.ts";
import { AttachmentStore } from "./attachments.ts";
import { Ledger, type EventDraft } from "./ledger.ts";
import { decodesHeic, HEIC_PHOTO, sharp } from "./photo-fixture.ts";
import { startBoundSession } from "./test-support.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(threadId = "operator-1", reserveBytes?: number) {
  const root = mkdtempSync(join(tmpdir(), "overseer-attachments-test-"));
  roots.push(root);
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  ledger.operatorDriver = "t3";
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
  return {
    ledger,
    epoch,
    store: new AttachmentStore(join(root, "spool"), ledger, undefined, reserveBytes),
  };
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

function writeRegisteredAttachment(
  ledger: Ledger,
  root: string,
  epoch: number,
  content: string,
  createdAt: number,
) {
  const id = randomUUID();
  writeFileSync(join(root, id), content);
  ledger.registerAttachment({
    id,
    filename: "fixture.txt",
    mime: "text/plain",
    sizeBytes: Buffer.byteLength(content),
    sha256: createHash("sha256").update(content).digest("hex"),
    sessionId: "session-1",
    ownerId: "desktop-client",
    connectionEpoch: epoch,
    createdAt,
  });
  return id;
}

/** A second daemon process opening the same ledger and spool, which sweeps on startup. */
function peerScript(): string {
  const path = join(roots.at(-1)!, "peer.ts");
  writeFileSync(
    path,
    `
import { DisplayImages } from "./display-images.ts";
import { png } from "./png-fixture.ts";
import { AttachmentStore } from ${JSON.stringify(join(import.meta.dir, "attachments.ts"))};
import { Ledger } from ${JSON.stringify(join(import.meta.dir, "ledger.ts"))};
const [database, spool] = process.argv.slice(2);
const ledger = new Ledger(database);
const store = new AttachmentStore(spool, ledger);
await store.sweep();
await store.close();
ledger.close();
process.stdout.write("swept");
`,
  );
  return path;
}

async function bindAndResolve(ledger: Ledger, store: AttachmentStore, epoch: number, id: string) {
  const command = task(epoch, [id]);
  ledger.commitCommand(
    command,
    () => [accepted(command.commandId)],
    undefined,
    undefined,
    "desktop-client",
  );
  return store.resolve(ledger.taskAttachmentRecords(command.commandId));
}

test.skipIf(!sharp)(
  "imported and uploaded pictures get display copies without changing the files",
  async () => {
    const { ledger, epoch, store } = setup();
    const prepare = spyOn(DisplayImages.prototype, "prepare");
    try {
      const source = png(256, 256);
      const sessionId = "session-1";
      const imported = await store.importDisplayAsset({
        sessionId,
        threadId: "operator-1",
        source: {
          type: "bytes",
          mime: "image/png",
          base64: source.toString("base64"),
          title: "Green",
        },
      });
      const uploaded = await store.upload({
        sessionId,
        ownerId: "desktop-client",
        epoch,
        filename: "green.png",
        body: body(source),
      });
      await bindAndResolve(ledger, store, epoch, uploaded.id);
      expect(prepare).toHaveBeenCalledTimes(2);
      await Promise.all(prepare.mock.results.map((result) => result.value));
      for (const { id } of [imported, uploaded]) {
        const shown = await store.assetResponse(sessionId, id, null, undefined, true);
        expect(shown.headers.get("content-type")).toBe("image/webp");
        expect((await shown.bytes()).length).toBeLessThan(source.length);
        const saved = await store.assetResponse(sessionId, id, null);
        expect(Buffer.from(await saved.bytes()).equals(source)).toBeTrue();
      }
    } finally {
      prepare.mockRestore();
      await store.close();
      ledger.close();
    }
  },
);

describe("daemon attachment spool", () => {
  test.each(["alias", "shared"])(
    "refuses an unsafe root (%s) even with a matching blob",
    async (kind) => {
      const { ledger, epoch, store } = setup();
      await store.close();
      const root = roots.at(-1)!;
      const unrelated = join(root, "unrelated");
      const configured = kind === "alias" ? join(root, "alias") : unrelated;
      mkdirSync(unrelated, { mode: 0o700 });
      if (kind === "alias") symlinkSync(unrelated, configured, "dir");
      else chmodSync(unrelated, 0o777);
      const now = Date.now();
      const expired = writeRegisteredAttachment(
        ledger,
        unrelated,
        epoch,
        "fixture",
        now - 3_600_001,
      );
      const current = writeRegisteredAttachment(ledger, unrelated, epoch, "current", now);
      const invalidStore = new AttachmentStore(configured, ledger);
      try {
        await invalidStore.sweep(now);
        await expect(bindAndResolve(ledger, invalidStore, epoch, current)).rejects.toThrow(
          "not private to this account",
        );
        expect(ledger.attachmentRecord(expired)?.id).toBe(expired);
        expect(readFileSync(join(unrelated, expired), "utf8")).toBe("fixture");
      } finally {
        await invalidStore.close();
        ledger.close();
      }
    },
  );

  test("concurrent stores delete only expired uploads and files this ledger let go of", async () => {
    const { ledger, epoch, store } = setup();
    await store.close();
    const now = Date.now();
    const kept = writeRegisteredAttachment(ledger, store.root, epoch, "retained", now);
    const expired = writeRegisteredAttachment(ledger, store.root, epoch, "old", now - 3_600_001);
    const [oldTemporary, freshTemporary] = [`.tmp-${randomUUID()}`, `.tmp-${randomUUID()}`];
    const others = [randomUUID(), freshTemporary, "notes.txt", ".tmp-not-an-upload"];
    for (const name of [oldTemporary, ...others]) writeFileSync(join(store.root, name), "fixture");
    for (const name of [oldTemporary, "notes.txt", ".tmp-not-an-upload"])
      utimesSync(join(store.root, name), new Date(0), new Date(0));
    const reopened = new Ledger(ledger.database.filename);
    const peer = new AttachmentStore(store.root, reopened);
    try {
      await Promise.all([store.sweep(now), peer.sweep(now)]);
      expect(ledger.attachmentIds()).toEqual([kept]);
      expect(ledger.removedAttachmentIds()).toEqual([]);
      expect(readdirSync(store.root).toSorted()).toEqual([kept, ...others].toSorted());
      expect(existsSync(join(store.root, expired))).toBeFalse();
    } finally {
      await peer.close();
      reopened.close();
      ledger.close();
    }
  });

  test("a restored ledger with a stale owner marker reads, uploads and keeps files it does not know", async () => {
    const { ledger, epoch, store } = setup();
    await store.close();
    const known = writeRegisteredAttachment(ledger, store.root, epoch, "kept", Date.now());
    const backup = join(roots.at(-1)!, "backup.sqlite");
    ledger.database.query("VACUUM INTO ?").run(backup);
    const later = writeRegisteredAttachment(ledger, store.root, epoch, "after", Date.now());
    ledger.close();

    // What v15.16.2 and earlier left: it names another file, so they refused every task here.
    symlinkSync("file-1-2-3", join(store.root, ".overseer-attachment-spool-v1"));
    const restored = new Ledger(backup);
    const reopened = new AttachmentStore(store.root, restored);
    try {
      expect(await reopened.resolve(restored.taskAttachmentRecords("without-attachments"))).toEqual(
        [],
      );
      const [resolved] = await bindAndResolve(restored, reopened, epoch, known);
      expect(Buffer.from(resolved!.dataBase64, "base64").toString()).toBe("kept");
      await reopened.upload({
        sessionId: "session-1",
        ownerId: "desktop-client",
        epoch,
        body: body(new TextEncoder().encode("new")),
        filename: "new.txt",
      });
      await reopened.sweep(Date.now() + 3_600_001);
      expect(readFileSync(join(store.root, later), "utf8")).toBe("after");
      expect(existsSync(join(store.root, known))).toBeTrue();
    } finally {
      await reopened.close();
      restored.close();
    }
  });

  test.skipIf(process.getuid?.() === 0)(
    "a clean-up that cannot delete refuses nothing and is retried",
    async () => {
      const { ledger, epoch, store } = setup();
      await store.close();
      const kept = writeRegisteredAttachment(ledger, store.root, epoch, "kept", Date.now());
      const expired = writeRegisteredAttachment(ledger, store.root, epoch, "old", 0);
      chmodSync(store.root, 0o500);
      const guarded = new AttachmentStore(store.root, ledger);
      try {
        await guarded.sweep();
        expect(existsSync(join(store.root, expired))).toBeTrue();
        expect(await bindAndResolve(ledger, guarded, epoch, kept)).toHaveLength(1);
        expect(ledger.removedAttachmentIds()).toEqual([expired]);
        chmodSync(store.root, 0o700);
        await guarded.sweep();
        expect(existsSync(join(store.root, expired))).toBeFalse();
        expect(ledger.removedAttachmentIds()).toEqual([]);
      } finally {
        chmodSync(store.root, 0o700);
        await guarded.close();
        ledger.close();
      }
    },
  );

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
    expect(rendered).toContain("light-dark(#fbf6f0, #12111a)");
    expect(rendered).toContain("#appearance=(light|dark)");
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
    expect(t3Rendered).toEndWith("</script><style>:root{--accent:orange}</style>");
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

  test("a peer daemon's startup sweep while an upload finishes cannot remove it", async () => {
    const { ledger, epoch, store } = setup();
    const script = peerScript();
    const database = join(roots.at(-1)!, "ledger.sqlite");
    let peer = "";
    const uploaded = await store.upload({
      sessionId: "session-1",
      ownerId: "desktop-client",
      epoch,
      filename: "notes.txt",
      body: body(new TextEncoder().encode("keep me")),
      // The last step before registration: another daemon starts and sweeps the shared spool.
      assertLive: () => {
        const run = Bun.spawnSync([process.execPath, script, database, store.root]);
        peer = run.stdout.toString();
      },
    });
    try {
      expect(peer).toBe("swept");
      expect(ledger.attachmentRecord(uploaded.id)?.id).toBe(uploaded.id);
      const [resolved] = await bindAndResolve(ledger, store, epoch, uploaded.id);
      expect(Buffer.from(resolved!.dataBase64, "base64").toString()).toBe("keep me");
    } finally {
      await store.close();
      ledger.close();
    }
  });

  test("a sweep in the same process during publication keeps the upload", async () => {
    const { ledger, epoch, store } = setup();
    const reopened = new Ledger(join(roots.at(-1)!, "ledger.sqlite"));
    const peer = new AttachmentStore(store.root, reopened);
    const register = ledger.registerAttachment.bind(ledger);
    const sweeps: Promise<void>[] = [];
    ledger.registerAttachment = (record) => {
      register(record);
      sweeps.push(store.sweep(), peer.sweep());
    };
    try {
      const uploaded = await store.upload({
        sessionId: "session-1",
        ownerId: "desktop-client",
        epoch,
        filename: "notes.txt",
        body: body(new TextEncoder().encode("same process")),
        assertLive: () => void sweeps.push(store.sweep(), peer.sweep()),
      });
      await Promise.all(sweeps);
      expect(sweeps).toHaveLength(4);
      const [resolved] = await bindAndResolve(ledger, store, epoch, uploaded.id);
      expect(Buffer.from(resolved!.dataBase64, "base64").toString()).toBe("same process");
    } finally {
      await Promise.all([store.close(), peer.close()]);
      reopened.close();
      ledger.close();
    }
  });

  test("leaves neither a row nor an upload when the file cannot be put in place", async () => {
    const { ledger, epoch, store } = setup();
    const register = ledger.registerAttachment.bind(ledger);
    let blocker = "";
    ledger.registerAttachment = (record) => {
      register(record);
      blocker = join(store.root, record.id);
      mkdirSync(join(blocker, "occupied"), { recursive: true });
    };
    try {
      await expect(
        store.upload({
          sessionId: "session-1",
          ownerId: "desktop-client",
          epoch,
          filename: "notes.txt",
          body: body(new TextEncoder().encode("never kept")),
        }),
      ).rejects.toThrow("rename");
      expect(ledger.attachmentIds()).toEqual([]);
      expect(readdirSync(store.root)).toEqual([basename(blocker)]);
    } finally {
      await store.close();
      ledger.close();
    }
  });

  test("a file that cannot be deleted keeps no other file or removal waiting", async () => {
    const { ledger, epoch, store } = setup();
    await store.close();
    const now = Date.now();
    const stuck = writeRegisteredAttachment(ledger, store.root, epoch, "stuck", 0);
    rmSync(join(store.root, stuck));
    mkdirSync(join(store.root, stuck, "occupied"), { recursive: true });
    const expired = writeRegisteredAttachment(ledger, store.root, epoch, "old", 0);
    const mine = writeRegisteredAttachment(ledger, store.root, epoch, "mine", now);
    ledger.expireAttachmentRecords(now);
    try {
      await store.remove(mine, "session-1", "desktop-client", epoch);
      expect(readdirSync(store.root)).toEqual([stuck]);
      expect(existsSync(join(store.root, expired))).toBeFalse();
      expect(ledger.removedAttachmentIds()).toEqual([stuck]);
    } finally {
      ledger.close();
    }
  });

  test("a deleted session takes its uploaded files with it", async () => {
    const { ledger, epoch, store } = setup();
    try {
      const uploaded = await store.upload({
        sessionId: "session-1",
        ownerId: "desktop-client",
        epoch,
        filename: "notes.txt",
        body: body(new TextEncoder().encode("private")),
      });
      expect(readdirSync(store.root)).toEqual([uploaded.id]);
      ledger.database.query("DELETE FROM sessions WHERE session_id = ?").run("session-1");
      await store.sweep();
      expect(readdirSync(store.root)).toEqual([]);
    } finally {
      await store.close();
      ledger.close();
    }
  });

  test.skipIf(!sharp || !decodesHeic)(
    "a HEIC photo is kept beside its JPEG, checked, and removed with it",
    async () => {
      const { ledger, epoch, store } = setup();
      const upload = () =>
        store.upload({
          sessionId: "session-1",
          ownerId: "desktop-client",
          epoch,
          filename: "IMG_1.heic",
          body: body(new Uint8Array(HEIC_PHOTO)),
        });
      const [sent, dropped] = [await upload(), await upload()];
      expect(sent).toMatchObject({ filename: "IMG_1.heic.jpg", mime: "image/jpeg" });
      const command = task(epoch, [sent.id]);
      ledger.commitCommand(
        command,
        () => [accepted(command.commandId)],
        undefined,
        undefined,
        "desktop-client",
      );
      const files = (id: string) => readdirSync(store.root).filter((name) => name.includes(id));
      expect(files(dropped.id)).toHaveLength(2);
      await store.remove(dropped.id, "session-1", "desktop-client", epoch);
      expect(files(dropped.id)).toEqual([]);

      const shown = await store.submitted("session-1", sent.id);
      expect(shown).toMatchObject({ filename: "IMG_1.heic.jpg", mime: "image/jpeg" });
      const original = await store.submitted("session-1", sent.id, true);
      expect(original).toMatchObject({ filename: "IMG_1.heic", mime: "image/heic" });
      expect(original!.bytes.equals(HEIC_PHOTO)).toBe(true);
      writeFileSync(
        join(
          store.root,
          files(sent.id).find((name) => name !== sent.id)!,
        ),
        "changed",
      );
      await expect(store.submitted("session-1", sent.id, true)).rejects.toThrow("integrity");
      await store.close();
      ledger.close();
    },
  );

  test.skipIf(!sharp || !decodesHeic)(
    "a conversation deleted while a HEIC photo is recorded leaves nothing behind",
    async () => {
      const { ledger, epoch, store } = setup();
      const register = ledger.registerAttachment.bind(ledger);
      let swept: Promise<void> | undefined;
      ledger.registerAttachment = (record) => {
        register(record);
        queueMicrotask(() => {
          ledger.database.query("DELETE FROM sessions WHERE session_id = ?").run("session-1");
          swept = store.sweep();
        });
      };
      await store
        .upload({
          sessionId: "session-1",
          ownerId: "desktop-client",
          epoch,
          filename: "IMG_1.heic",
          body: body(new Uint8Array(HEIC_PHOTO)),
        })
        .catch(() => undefined);
      await swept;
      expect(readdirSync(store.root)).toEqual([]);
      await store.close();
      ledger.close();
    },
  );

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
    expect(
      (await store.resolve(ledger.taskAttachmentRecords(command.commandId))).map(({ id }) => id),
    ).toEqual([second.id, first.id]);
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
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        store.upload({
          sessionId: "session-1",
          ownerId: "desktop-client",
          epoch,
          filename: "photo.heic",
          body: body(Buffer.from("\0\0\0\x24ftypheic\0\0\0\0mif1MiPr", "latin1")),
        }),
      ).rejects.toThrow("Could not convert the HEIC photo");
      expect(warning).toHaveBeenCalledWith("HEIC conversion failed", expect.stringMatching(/.+/));
    } finally {
      warning.mockRestore();
    }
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

function brainSetup() {
  const root = mkdtempSync(join(tmpdir(), "overseer-attachments-test-"));
  roots.push(root);
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  ledger.operatorDriver = "brain";
  const epoch = ledger.startSessionConnection("session-1", "openai", "desktop");
  return { ledger, epoch, store: new AttachmentStore(join(root, "spool"), ledger) };
}

const uploadNotes = (store: AttachmentStore, epoch: number) =>
  store.upload({
    sessionId: "session-1",
    ownerId: "desktop-client",
    epoch,
    filename: "notes.txt",
    body: body(new TextEncoder().encode("synthetic notes")),
  });

const receipts = (ledger: Ledger) =>
  ledger.database.query("SELECT command_id FROM command_receipts").all();

describe("attachments on a Brain generation", () => {
  test("rejects a foreign upload without consuming it, then admits the owner exactly once", async () => {
    const { ledger, epoch, store } = brainSetup();
    expect(ledger.operatorGeneration("session-1")?.driver).toBe("brain");
    const uploaded = await uploadNotes(store, epoch);
    const published: unknown[] = [];
    const before = receipts(ledger);

    expect(() =>
      ledger.commitCommand(
        task(epoch, [uploaded.id]),
        () => [accepted("command-1")],
        (event) => published.push(event),
        undefined,
        "different-client",
      ),
    ).toThrow(/unauthorized/);
    expect(published).toEqual([]);
    expect(receipts(ledger)).toEqual(before);
    expect(ledger.taskDispatchForCommand("command-1")).toBeNull();
    expect(ledger.attachmentRecord(uploaded.id)?.boundCommandId).toBeUndefined();

    const send = (id: string) =>
      ledger.commitCommand(
        task(epoch, [uploaded.id], id),
        () => [accepted(id)],
        undefined,
        undefined,
        "desktop-client",
      );
    expect(send("command-1").duplicate).toBe(false);
    expect(send("command-1").duplicate).toBe(true);
    expect(() => send("command-2")).toThrow(/already submitted/);
    expect(await store.resolve(ledger.taskAttachmentRecords("command-1"))).toMatchObject([
      { filename: "notes.txt", dataBase64: Buffer.from("synthetic notes").toString("base64") },
    ]);
    await store.close();
    ledger.close();
  });

  test("one file that cannot go leaves the entire selection unbound and removable", async () => {
    const { ledger, epoch, store } = brainSetup();
    const notes = await uploadNotes(store, epoch);
    const audio = await store.upload({
      sessionId: "session-1",
      ownerId: "desktop-client",
      epoch,
      filename: "audio.wav",
      body: body(Buffer.from("RIFF1234WAVE")),
    });
    const before = receipts(ledger);
    expect(() =>
      ledger.commitCommand(
        task(epoch, [notes.id, audio.id, crypto.randomUUID()]),
        () => [accepted("command-1")],
        undefined,
        undefined,
        "desktop-client",
      ),
    ).toThrow(/missing/);
    expect(receipts(ledger)).toEqual(before);
    for (const file of [notes, audio])
      await store.remove(file.id, "session-1", "desktop-client", epoch);
    await store.close();
    ledger.close();
  });

  test("an exact replay of a task admitted on T3 keeps its receipt after a Reset onto Brain", async () => {
    const { ledger, epoch, store } = setup();
    const uploaded = await uploadNotes(store, epoch);
    const command = task(epoch, [uploaded.id]);
    ledger.commitCommand(
      command,
      () => [accepted(command.commandId)],
      undefined,
      undefined,
      "desktop-client",
    );
    // The task ends, so the session may be Reset onto a Brain generation.
    ledger.claimTaskDispatch(command.commandId);
    ledger.transitionTaskDispatch(command.commandId, "dispatching", "completed");
    ledger.operatorDriver = "brain";
    ledger.commitSessionReset({
      protocolVersion: 1,
      sessionId: "session-1",
      provider: "openai",
      connectionEpoch: epoch,
      eventId: "event-reset",
      commandId: "reset-1",
      source: "desktop",
      ingestionPolicy: "eligible",
      createdAt: "2026-08-01T12:01:00.000Z",
      type: "SessionReset",
      payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
    });
    expect(ledger.operatorGeneration("session-1")?.driver).toBe("brain");
    expect(
      ledger.commitCommand(command, () => [], undefined, undefined, "desktop-client").duplicate,
    ).toBe(true);
    await store.close();
    ledger.close();
  });
});

test("upgrading a ledger keeps old messages and a new turn can bring a large video by reference", async () => {
  const { ledger, epoch, store } = brainSetup();
  const notes = await uploadNotes(store, epoch);
  await bindAndResolve(ledger, store, epoch, notes.id);
  ledger.claimTaskDispatch("command-1");
  ledger.transitionTaskDispatch("command-1", "dispatching", "completed");
  const path = ledger.database.filename;
  // Recreate the previous size constraint on a populated spool.
  const table = ledger.database
    .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='attachments'")
    .get()!;
  ledger.database.exec(`
    CREATE TABLE old AS SELECT * FROM attachments;
    DROP TABLE attachments;
    ${table.sql.replace(/size_bytes INTEGER NOT NULL CHECK \([^)]+\)/, "size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0 AND size_bytes <= 10485760)")};
    INSERT INTO attachments SELECT * FROM old;
    DROP TABLE old;
    PRAGMA user_version = 101;
  `);
  await store.close();
  ledger.close();

  const upgraded = new Ledger(path);
  const reopened = new AttachmentStore(store.root, upgraded);
  try {
    expect(await reopened.resolve(upgraded.taskAttachmentRecords("command-1"))).toMatchObject([
      { filename: "notes.txt" },
    ]);
    const block = new Uint8Array(1024 * 1024);
    let remaining = 21;
    const video = await reopened.upload({
      sessionId: "session-1",
      ownerId: "desktop-client",
      epoch,
      filename: "trip.mp4",
      body: new ReadableStream({
        start(control) {
          control.enqueue(Buffer.from("0000ftypisom"));
        },
        pull(control) {
          if (remaining-- > 0) control.enqueue(block);
          else control.close();
        },
      }),
    });
    const turn = task(epoch, [video.id], "another");
    const committed = upgraded.commitCommand(
      turn,
      () => [accepted("another")],
      undefined,
      undefined,
      "desktop-client",
    );
    expect(committed.events[0]?.payload).toMatchObject({
      submission: { attachments: [{ sizeBytes: 10 * 1024 * 1024 }] },
    });
    expect(upgraded.taskAttachmentRecords("another")[0]?.sizeBytes).toBe(video.sizeBytes);
    expect(upgraded.claimTaskDispatch("another")).toBeTruthy();
    expect(await reopened.resolve(upgraded.taskAttachmentRecords("another"))).toEqual([]);
    expect(await reopened.submittedPath("another-session", video.id)).toBeUndefined();
    const movie = await reopened.submittedPath("session-1", video.id);
    expect(Bun.file(movie!.path).size).toBe(video.sizeBytes);
    expect(upgraded.removedAttachmentIds()).toEqual([]);
    expect(
      upgraded.database
        .query("SELECT name FROM sqlite_master WHERE type='trigger' AND name='attachment_removed'")
        .get(),
    ).toBeTruthy();
  } finally {
    await reopened.close();
    upgraded.close();
  }
});

test("an incomplete upload leaves no usable attachment or partial original", async () => {
  const { ledger, epoch, store } = brainSetup();
  try {
    const input = { sessionId: "session-1", ownerId: "phone", epoch, filename: "short.mp4" };
    await expect(
      store.upload({ ...input, body: body(Buffer.from("0000ftypisom")), contentLength: 256 }),
    ).rejects.toThrow("incomplete");
    await expect(
      store.upload({
        ...input,
        body: body(Buffer.from("movie")),
        contentLength: Number.MAX_SAFE_INTEGER,
      }),
    ).rejects.toThrow("disk space");
    expect(ledger.attachmentIds()).toEqual([]);
    expect(readdirSync(store.root)).toEqual([]);
  } finally {
    await store.close();
    ledger.close();
  }
});

test("a message resumes on a different connection overnight, only from its own phone", async () => {
  const { ledger, store, epoch } = setup();
  const id = randomUUID();
  const phone = "android:device";
  try {
    const movie = Buffer.from("0000ftypisom" + "x".repeat(10000));
    const part = (offset: number, bytes: Buffer) =>
      store.appendPart(phone, id, offset, body(bytes));
    expect(await part(0, movie.subarray(0, 91))).toBe(91);
    await store.sweep(Date.now() + 12 * 3600_000);
    const back = new AttachmentStore(store.root, ledger);
    expect(await back.partSize(phone, id)).toBe(91);
    expect(await back.partSize("android:another", id)).toBe(0);
    await expect(part(0, movie)).rejects.toThrow("offset");
    expect(await back.appendPart(phone, id, 91, body(movie.subarray(91)))).toBe(movie.length);
    const file = await back.fromParts({
      sessionId: "session-1",
      ownerId: phone,
      epoch,
      filename: "film.mp4",
      transfer: id,
      expectedHash: createHash("sha256").update(movie).digest("hex"),
    });
    await back.dropParts(phone, id);
    expect(await back.partSize(phone, id)).toBe(0);
    expect(readFileSync(join(store.root, file.id)).equals(movie)).toBeTrue();
    await back.close();
  } finally {
    await store.close();
    ledger.close();
  }
});

test("an oversized film is refused on part one and the partial file goes on a full disk", async () => {
  const { store, ledger } = setup();
  const id = randomUUID();
  const owner = "android:phone";
  try {
    await expect(
      store.appendPart(owner, id, 0, body(Buffer.from("first")), Number.MAX_SAFE_INTEGER),
    ).rejects.toThrow("disk space");
    expect(await store.partSize(owner, id)).toBe(0);
    await store.appendPart(owner, id, 0, body(Buffer.from("first")));
    const full = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(Object.assign(new Error("full"), { code: "ENOSPC" }));
      },
    });
    await expect(store.appendPart(owner, id, 5, full)).rejects.toThrow("disk space");
    expect(readdirSync(store.root)).toEqual([]);
  } finally {
    await store.close();
    ledger.close();
  }
});

// Run only in a private mount namespace with TMPDIR on a 150 MiB tmpfs.
test.skipIf(!process.env.OVERSEER_TEST_SMALL_DISK)(
  "a 150 MiB disk keeps room for chat",
  async () => {
    const { store, ledger } = setup("operator-1", 16 * 1024 * 1024);
    const id = randomUUID();
    const owner = "android:phone";
    try {
      const { statfs } = await import("node:fs/promises");
      const { bsize, blocks } = await statfs(tmpdir());
      expect(bsize * blocks).toBe(150 * 1024 * 1024);
      const part = Buffer.alloc(8 * 1024 * 1024);
      await expect(store.appendPart(owner, id, 0, body(part), 148 * 1024 * 1024)).rejects.toThrow(
        "disk space",
      );
      expect(await store.partSize(owner, id)).toBe(0);
      // A second writer consumes what was free when the upload began.
      await store.appendPart(owner, id, 0, body(part), part.length * 2);
      const filler = join(store.root, "other");
      const { bavail } = await statfs(store.root);
      writeFileSync(filler, Buffer.alloc((bavail - 16) * bsize));
      await expect(
        store.appendPart(owner, id, part.length, body(part), part.length * 2),
      ).rejects.toThrow("disk space");
      expect(await store.partSize(owner, id)).toBe(0);
      ledger.database.run("CREATE TABLE probe (v TEXT)");
      for (let n = 0; n < 100; n++)
        ledger.database.run("INSERT INTO probe VALUES (randomblob(4096))");
      expect(ledger.database.query("SELECT COUNT(*) AS writes FROM probe").get()).toEqual({
        writes: 100,
      });
    } finally {
      await store.close();
      ledger.close();
    }
  },
);
