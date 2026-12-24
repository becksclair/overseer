import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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
import { existsSync, writeFileSync } from "node:fs";
import { AttachmentStore } from ${JSON.stringify(join(import.meta.dir, "attachments.ts"))};
import { Ledger } from ${JSON.stringify(join(import.meta.dir, "ledger.ts"))};
const [database, spool, signal] = process.argv.slice(2);
const ledger = new Ledger(database);
if (signal) {
  // Fail fast instead of waiting out the default busy timeout on the uploader's write.
  ledger.database.exec("PRAGMA busy_timeout = 200");
  writeFileSync(signal + ".ready", "");
  const deadline = Date.now() + 10_000;
  while (!existsSync(signal + ".go")) {
    if (Date.now() > deadline) process.exit(2);
    await Bun.sleep(5);
  }
}
const store = new AttachmentStore(spool, ledger);
let outcome = "swept";
try {
  await store.sweep();
} catch (error) {
  outcome = (error as { code?: string }).code ?? "failed";
}
// Closing retries the startup sweep, which can fail the same way.
await store.close().catch(() => {});
ledger.close();
if (signal) writeFileSync(signal + ".done", outcome);
else process.stdout.write(outcome);
`,
  );
  return path;
}

function waitForFileSync(path: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${path}`);
    Bun.sleepSync(5);
  }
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
  return store.resolve(command.commandId);
}

describe("daemon attachment spool", () => {
  test.each(["mixed", "generated names only"])(
    "refuses an unrelated configured root with %s",
    async (kind) => {
      const { ledger, epoch, store } = setup();
      await store.close();
      const unrelated = join(roots.at(-1)!, "unrelated");
      mkdirSync(unrelated, { mode: 0o700 });
      const now = Date.now();
      const expired = writeRegisteredAttachment(
        ledger,
        store.root,
        epoch,
        "actual blob",
        now - 3_600_001,
      );
      const unrelatedFiles = {
        [randomUUID()]: "other UUID file",
        [expired]: kind === "mixed" ? "actual blob" : "wrong bytes",
        ...(kind === "mixed" ? { "notes.txt": "unrelated notes" } : {}),
      };
      for (const [name, content] of Object.entries(unrelatedFiles))
        writeFileSync(join(unrelated, name), content);
      const invalidStore = new AttachmentStore(unrelated, ledger);
      try {
        await expect(invalidStore.sweep(now)).rejects.toThrow("not a dedicated spool");
        expect(ledger.attachmentRecord(expired)?.createdAt).toBe(now - 3_600_001);
        expect(readFileSync(join(store.root, expired), "utf8")).toBe("actual blob");
        for (const [name, content] of Object.entries(unrelatedFiles))
          expect(readFileSync(join(unrelated, name), "utf8")).toBe(content);
      } finally {
        await invalidStore.close();
        ledger.close();
      }
    },
  );

  test("adopts the ledger's legacy sidecar with only an orphaned upload", async () => {
    const root = mkdtempSync(join(tmpdir(), "overseer-attachments-test-"));
    roots.push(root);
    const databasePath = join(root, "ledger.sqlite");
    const sidecar = `${databasePath}.attachments`;
    mkdirSync(sidecar, { mode: 0o700 });
    const orphan = join(sidecar, randomUUID());
    writeFileSync(orphan, "orphan");
    const ledger = new Ledger(databasePath);
    const store = new AttachmentStore(sidecar, ledger);
    try {
      await store.sweep();
      expect(existsSync(orphan)).toBeFalse();
    } finally {
      await store.close();
      ledger.close();
    }
  });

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
      const invalidStore = new AttachmentStore(configured, ledger);
      try {
        await expect(invalidStore.sweep(now)).rejects.toThrow("not a dedicated spool");
        expect(ledger.attachmentRecord(expired)?.id).toBe(expired);
        expect(readFileSync(join(unrelated, expired), "utf8")).toBe("fixture");
      } finally {
        await invalidStore.close();
        ledger.close();
      }
    },
  );

  test("concurrent stores adopt a verified legacy spool and expire only generated files", async () => {
    const { ledger, epoch, store } = setup();
    await store.close();
    const legacy = join(roots.at(-1)!, "legacy");
    mkdirSync(legacy, { mode: 0o700 });
    const now = Date.now();
    const kept = writeRegisteredAttachment(ledger, legacy, epoch, "retained", now);
    const expired = writeRegisteredAttachment(ledger, legacy, epoch, "expired", now - 3_600_001);
    const orphan = randomUUID();
    const oldTemporary = `.tmp-${randomUUID()}`;
    const freshTemporary = `.tmp-${randomUUID()}`;
    for (const name of [orphan, oldTemporary, freshTemporary])
      writeFileSync(join(legacy, name), "fixture");
    utimesSync(join(legacy, oldTemporary), new Date(now - 3_600_001), new Date(now - 3_600_001));
    const adopted = new AttachmentStore(legacy, ledger);
    const reopened = new Ledger(join(roots.at(-1)!, "ledger.sqlite"));
    const peer = new AttachmentStore(legacy, reopened);
    try {
      await Promise.all([adopted.sweep(now), peer.sweep(now)]);
      expect(ledger.attachmentRecord(expired)).toBeUndefined();
      expect(ledger.attachmentRecord(kept)?.id).toBe(kept);
      expect(readFileSync(join(legacy, kept), "utf8")).toBe("retained");
      expect(existsSync(join(legacy, expired))).toBeFalse();
      expect(existsSync(join(legacy, orphan))).toBeFalse();
      expect(existsSync(join(legacy, oldTemporary))).toBeFalse();
      expect(existsSync(join(legacy, freshTemporary))).toBeTrue();

      for (const name of ["notes.txt", ".tmp-not-an-upload"]) {
        writeFileSync(join(legacy, name), "unrelated");
        utimesSync(join(legacy, name), new Date(0), new Date(0));
      }
      await adopted.sweep(now);
      expect(readFileSync(join(legacy, "notes.txt"), "utf8")).toBe("unrelated");
      expect(readFileSync(join(legacy, ".tmp-not-an-upload"), "utf8")).toBe("unrelated");
    } finally {
      await Promise.all([adopted.close(), peer.close()]);
      reopened.close();
      ledger.close();
    }
  });

  test("direct sweep revalidates the spool after its root is replaced", async () => {
    const { ledger, epoch, store } = setup();
    await store.close();
    const now = Date.now();
    const attachment = writeRegisteredAttachment(ledger, store.root, epoch, "genuine", now);
    const original = `${store.root}-original`;
    renameSync(store.root, original);
    mkdirSync(store.root, { mode: 0o700 });
    writeFileSync(join(store.root, attachment), "unrelated");
    try {
      await expect(store.sweep(now + 3_600_001)).rejects.toThrow("not a dedicated spool");
      expect(ledger.attachmentRecord(attachment)?.id).toBe(attachment);
      expect(readFileSync(join(store.root, attachment), "utf8")).toBe("unrelated");
      expect(readFileSync(join(original, attachment), "utf8")).toBe("genuine");
    } finally {
      await store.close();
      ledger.close();
    }
  });

  test("only one ledger can claim a concurrently opened empty spool", async () => {
    const first = setup();
    const second = setup();
    await Promise.all([first.store.close(), second.store.close()]);
    const shared = join(roots.at(-1)!, "shared-spool");
    mkdirSync(shared, { mode: 0o700 });
    const claims = [first, second].map(({ ledger, epoch }) => ({
      ledger,
      epoch,
      store: new AttachmentStore(shared, ledger),
    }));
    try {
      const results = await Promise.allSettled(claims.map(({ store }) => store.sweep()));
      expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      const winning = results.findIndex(({ status }) => status === "fulfilled");
      const owner = claims[winning]!;
      const other = claims[1 - winning]!;
      const id = writeRegisteredAttachment(owner.ledger, shared, owner.epoch, "kept", Date.now());
      await expect(other.store.sweep()).rejects.toThrow("not a dedicated spool");
      expect(readFileSync(join(shared, id), "utf8")).toBe("kept");
      expect(owner.ledger.attachmentRecord(id)?.id).toBe(id);
    } finally {
      await Promise.all(claims.map(({ store }) => store.close()));
      for (const { ledger } of claims) ledger.close();
    }
  });

  test("retains its claim when the durable ledger and spool are moved together", async () => {
    const { ledger, epoch, store } = setup();
    await store.close();
    const id = writeRegisteredAttachment(ledger, store.root, epoch, "kept", Date.now());
    const root = roots.at(-1)!;
    const originalDatabase = ledger.database.filename;
    ledger.close();
    const nextDatabase = join(root, "moved.sqlite");
    const nextSpool = `${nextDatabase}.attachments`;
    renameSync(originalDatabase, nextDatabase);
    renameSync(store.root, nextSpool);
    const reopened = new Ledger(nextDatabase);
    const moved = new AttachmentStore(nextSpool, reopened);
    try {
      await moved.sweep();
      expect(readFileSync(join(nextSpool, id), "utf8")).toBe("kept");
      expect(reopened.attachmentRecord(id)?.id).toBe(id);
    } finally {
      await moved.close();
      reopened.close();
    }
  });

  test("keeps its claim when a reboot renumbers the volume", async () => {
    const { ledger, epoch, store } = setup();
    await store.close();
    const id = writeRegisteredAttachment(ledger, store.root, epoch, "kept", Date.now());
    const marker = join(store.root, ".overseer-attachment-spool-v1");
    const [kind, volume, ...file] = readlinkSync(marker).split("-");
    rmSync(marker);
    symlinkSync([kind, BigInt(volume!) + 2n, ...file].join("-"), marker);
    const restarted = new AttachmentStore(store.root, ledger);
    try {
      await restarted.sweep();
      expect(readFileSync(join(store.root, id), "utf8")).toBe("kept");
      expect(ledger.attachmentRecord(id)?.id).toBe(id);
    } finally {
      await restarted.close();
      ledger.close();
    }
  });

  test("a copied ledger cannot claim the source ledger's spool", async () => {
    const { ledger, epoch, store } = setup();
    await store.close();
    const now = Date.now();
    const id = writeRegisteredAttachment(ledger, store.root, epoch, "source", now - 3_600_001);
    const databasePath = ledger.database.filename;
    ledger.close();
    const clonePath = join(roots.at(-1)!, "clone.sqlite");
    copyFileSync(databasePath, clonePath);
    const clone = new Ledger(clonePath);
    const contender = new AttachmentStore(store.root, clone);
    try {
      await expect(contender.sweep(now)).rejects.toThrow("not a dedicated spool");
      expect(clone.attachmentRecord(id)?.id).toBe(id);
      expect(readFileSync(join(store.root, id), "utf8")).toBe("source");
    } finally {
      await contender.close();
      clone.close();
    }
  });

  test.skipIf(process.getuid?.() === 0)(
    "a failed marker publication leaves the expiry and cleanup retryable",
    async () => {
      const { ledger, epoch, store } = setup();
      await store.close();
      const legacy = join(roots.at(-1)!, "legacy");
      mkdirSync(legacy, { mode: 0o700 });
      const now = Date.now();
      const id = writeRegisteredAttachment(ledger, legacy, epoch, "retry", now - 3_600_001);
      chmodSync(legacy, 0o500);
      const guarded = new AttachmentStore(legacy, ledger);
      try {
        await expect(guarded.sweep(now)).rejects.toMatchObject({ code: "EACCES" });
        expect(ledger.attachmentRecord(id)?.id).toBe(id);
        expect(readFileSync(join(legacy, id), "utf8")).toBe("retry");
        chmodSync(legacy, 0o700);
        await guarded.sweep(now);
        expect(ledger.attachmentRecord(id)).toBeUndefined();
        expect(existsSync(join(legacy, id))).toBeFalse();
      } finally {
        chmodSync(legacy, 0o700);
        await guarded.close();
        ledger.close();
      }
    },
  );

  test("two stores using the same in-memory ledger share its spool claim", async () => {
    const root = mkdtempSync(join(tmpdir(), "overseer-attachments-test-"));
    roots.push(root);
    const ledger = new Ledger(":memory:");
    const first = new AttachmentStore(root, ledger);
    try {
      await first.sweep();
      const second = new AttachmentStore(root, ledger);
      await second.sweep();
      await second.close();
    } finally {
      await first.close();
      ledger.close();
    }
  });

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

  test("a peer sweep that lists the published file waits for its row", async () => {
    const { ledger, epoch, store } = setup();
    const script = peerScript();
    const database = join(roots.at(-1)!, "ledger.sqlite");
    const signal = join(roots.at(-1)!, "peer-signal");
    const peer = Bun.spawn([process.execPath, script, database, store.root, signal]);
    const register = ledger.registerAttachment.bind(ledger);
    let listed = false;
    // Only this ledger instance: pause inside the registering transaction, after publication.
    ledger.registerAttachment = (record, publish) =>
      register(record, () => {
        publish?.();
        listed = existsSync(join(store.root, record.id));
        writeFileSync(`${signal}.go`, "");
        waitForFileSync(`${signal}.done`);
      });
    try {
      const deadline = Date.now() + 10_000;
      while (!existsSync(`${signal}.ready`)) {
        if (peer.exitCode !== null) throw new Error(`Peer exited early with ${peer.exitCode}`);
        if (Date.now() > deadline) throw new Error("Peer never became ready");
        await Bun.sleep(5);
      }
      const uploaded = await store.upload({
        sessionId: "session-1",
        ownerId: "desktop-client",
        epoch,
        filename: "notes.txt",
        body: body(new TextEncoder().encode("keep me too")),
      });
      expect(await peer.exited).toBe(0);
      expect(listed).toBeTrue();
      // The peer listed the file, then could not take the write lock to expire and compare.
      expect(readFileSync(`${signal}.done`, "utf8")).toBe("SQLITE_BUSY");
      const [resolved] = await bindAndResolve(ledger, store, epoch, uploaded.id);
      expect(Buffer.from(resolved!.dataBase64, "base64").toString()).toBe("keep me too");
    } finally {
      peer.kill();
      await peer.exited;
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
    ledger.registerAttachment = (record, publish) =>
      register(record, () => {
        publish?.();
        sweeps.push(store.sweep(), peer.sweep());
      });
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

  test.each(["rename fails", "registration rolls back after publishing"] as const)(
    "leaves neither a row nor a file when %s",
    async (failure) => {
      const { ledger, epoch, store } = setup();
      const register = ledger.registerAttachment.bind(ledger);
      let blocker = "";
      let injected: unknown;
      let publishedBeforeRollback = false;
      ledger.registerAttachment = (record, publish) =>
        register(record, () => {
          if (failure === "rename fails") {
            // Occupy the final name with a non-empty directory so the rename itself fails.
            blocker = join(store.root, record.id);
            mkdirSync(join(blocker, "occupied"), { recursive: true });
            try {
              publish?.();
            } catch (error) {
              injected = error;
              throw error;
            }
          } else {
            publish?.();
            publishedBeforeRollback = existsSync(join(store.root, record.id));
            injected = new Error("Registration failed after publishing");
            throw injected;
          }
        });
      try {
        const upload = store.upload({
          sessionId: "session-1",
          ownerId: "desktop-client",
          epoch,
          filename: "notes.txt",
          body: body(new TextEncoder().encode("never kept")),
        });
        // Only the failure injected at publication may reject the upload.
        expect(await upload.catch((error: unknown) => error)).toBe(injected);
        expect(injected).toBeDefined();
        if (failure !== "rename fails") expect(publishedBeforeRollback).toBeTrue();
        expect(ledger.attachmentIds()).toEqual([]);
        const left = readdirSync(store.root).filter((name) => !name.startsWith(".overseer"));
        expect(left).toEqual(failure === "rename fails" ? [basename(blocker)] : []);
        if (blocker) expect(existsSync(join(blocker, "occupied"))).toBeTrue();
      } finally {
        await store.close();
        ledger.close();
      }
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
    expect(await store.resolve("command-1")).toMatchObject([
      { filename: "notes.txt", dataBase64: Buffer.from("synthetic notes").toString("base64") },
    ]);
    await store.close();
    ledger.close();
  });

  test("unsupported media leaves the entire selection unbound and removable", async () => {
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
        task(epoch, [notes.id, audio.id]),
        () => [accepted("command-1")],
        undefined,
        undefined,
        "desktop-client",
      ),
    ).toThrow(/audio or video/);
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
