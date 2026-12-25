import { createHash, randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { lstat, open, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join, parse, resolve } from "node:path";
import type { OperatorAssetSource } from "@overseer/operator-contract";
import {
  localDisplayAssetRoots,
  importDisplayAsset,
  mediaMime,
  safeFilename,
  sessionAssetResponse,
  type DisplayAssetRoots,
} from "./display-assets.ts";
import { MAX_ATTACHMENT_BYTES, type AttachmentMetadata } from "@overseer/protocol";
import { heicToJpeg, isHeic } from "./heic.ts";
import type { AttachmentRecord, Ledger } from "./ledger.ts";

const READY_TTL_MS = 60 * 60 * 1_000;
const GENERATED_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const TEMPORARY_PREFIX = ".tmp-";

function isTemporaryUpload(name: string): boolean {
  return (
    name.startsWith(TEMPORARY_PREFIX) && GENERATED_ID.test(name.slice(TEMPORARY_PREFIX.length))
  );
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export class UnsupportedAttachmentError extends Error {}

export class AttachmentStore {
  readonly root: string;
  private initialized: Promise<void>;
  private readonly startupClean: Promise<void>;

  constructor(
    root: string,
    private readonly ledger: Ledger,
    private readonly displayRoots: DisplayAssetRoots = localDisplayAssetRoots(),
  ) {
    this.root = resolve(root);
    this.initialized = this.initialize();
    this.startupClean = this.sweep();
  }

  /** The private folder; if it could not be prepared, the next caller retries it. */
  private ready(): Promise<void> {
    this.initialized = this.initialized.catch(() => this.initialize());
    return this.initialized;
  }

  private async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await this.assertPrivateRoot();
  }

  private async assertPrivateRoot(): Promise<void> {
    const root = await lstat(this.root);
    const uid = process.getuid?.();
    if (!root.isDirectory() || (root.mode & 0o022) !== 0 || (uid !== undefined && root.uid !== uid))
      throw new Error("Attachment folder is not private to this account");
  }

  async upload(input: {
    sessionId: string;
    ownerId: string;
    epoch: number;
    body: ReadableStream<Uint8Array> | null;
    filename: string;
    assertLive?: () => void;
  }): Promise<AttachmentMetadata> {
    await this.ready();
    if (!input.body) throw new Error("Attachment body is required");
    const id = randomUUID();
    const temporaryPath = join(this.root, `${TEMPORARY_PREFIX}${id}`);
    const handle = await open(temporaryPath, "wx", 0o600);
    const hash = createHash("sha256");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const prefix = new Uint8Array(16);
    let prefixLength = 0;
    let sizeBytes = 0;
    let validText = true;
    let registered = false;
    const reader = input.body.getReader();
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        const bytes = next.value;
        sizeBytes += bytes.byteLength;
        if (sizeBytes > MAX_ATTACHMENT_BYTES) throw new Error("Attachment exceeds 10 MiB");
        const copied = Math.min(prefix.byteLength - prefixLength, bytes.byteLength);
        if (copied > 0) {
          prefix.set(bytes.subarray(0, copied), prefixLength);
          prefixLength += copied;
        }
        if (validText)
          try {
            if (decoder.decode(bytes, { stream: true }).includes("\0")) validText = false;
          } catch {
            validText = false;
          }
        hash.update(bytes);
        await handle.write(bytes);
      }
      if (validText)
        try {
          if (decoder.decode().includes("\0")) validText = false;
        } catch {
          validText = false;
        }
      const start = prefix.subarray(0, prefixLength);
      // No app can show a HEIC photo and no model reads one, so it is kept as a full-size JPEG.
      const jpeg = isHeic(start)
        ? await heicToJpeg(await readFile(temporaryPath), MAX_ATTACHMENT_BYTES)
        : undefined;
      if (jpeg) {
        await handle.truncate(0);
        await handle.write(jpeg, 0, jpeg.byteLength, 0);
        sizeBytes = jpeg.byteLength;
      }
      const mime = jpeg
        ? "image/jpeg"
        : (mediaMime(start, input.filename) ?? (validText ? "text/plain" : undefined));
      if (!mime) throw new UnsupportedAttachmentError("Unsupported attachment type");
      await handle.sync();
      await handle.close();
      input.assertLive?.();
      const metadata: AttachmentRecord = {
        id,
        filename: jpeg
          ? `${parse(safeFilename(input.filename)).name.slice(0, 180)} (from HEIC).jpg`
          : safeFilename(input.filename),
        mime,
        sizeBytes,
        sha256: (jpeg ? createHash("sha256").update(jpeg) : hash).digest("hex"),
        sessionId: input.sessionId,
        ownerId: input.ownerId,
        connectionEpoch: input.epoch,
        createdAt: Date.now(),
      };
      // The row comes first: a crash between the two leaves a row and a temporary file, which expire.
      this.ledger.registerAttachment(metadata);
      registered = true;
      renameSync(temporaryPath, join(this.root, id));
      return {
        id: metadata.id,
        filename: metadata.filename,
        mime: metadata.mime,
        sizeBytes: metadata.sizeBytes,
        sha256: metadata.sha256,
      };
    } catch (error) {
      try {
        await handle.close();
      } catch {
        // Already closed after a successful stream.
      }
      await rm(temporaryPath, { force: true });
      if (registered)
        await this.cleanUp(async () => {
          this.ledger.removeReadyAttachment(id, input.sessionId, input.ownerId, input.epoch);
        });
      throw error;
    }
  }

  importDisplayAsset(input: { sessionId: string; threadId: string; source: OperatorAssetSource }) {
    return importDisplayAsset(this.ledger, this.displayRoots, input);
  }

  async assetResponse(sessionId: string, id: string, range: string | null) {
    await this.ready();
    return sessionAssetResponse(this.ledger, this.root, sessionId, id, range);
  }

  async remove(id: string, sessionId: string, ownerId: string, epoch: number): Promise<void> {
    await this.ready();
    this.ledger.removeReadyAttachment(id, sessionId, ownerId, epoch);
    await this.deleteRemovedFiles();
  }

  async resolve(commandId: string): Promise<Array<AttachmentMetadata & { dataBase64: string }>> {
    const records = this.ledger.taskAttachmentRecords(commandId);
    if (!records.length) return [];
    await this.ready();
    const resolved = [] as Array<AttachmentMetadata & { dataBase64: string }>;
    for (const record of records) {
      const bytes = await this.bytes(record);
      resolved.push({
        id: record.id,
        filename: record.filename,
        mime: record.mime,
        sizeBytes: record.sizeBytes,
        sha256: record.sha256,
        dataBase64: bytes.toString("base64"),
      });
    }
    return resolved;
  }

  /** A file the owner sent with a message of this session, exactly as they sent it. */
  async submitted(sessionId: string, id: string) {
    const record = this.ledger.attachmentRecord(id);
    if (record?.sessionId !== sessionId || !record.boundCommandId) return undefined;
    await this.ready();
    const { filename, mime } = record;
    return { filename, mime, bytes: await this.bytes(record) };
  }

  private async bytes(record: AttachmentRecord) {
    const bytes = await readFile(join(this.root, record.id));
    if (
      bytes.byteLength !== record.sizeBytes ||
      createHash("sha256").update(bytes).digest("hex") !== record.sha256
    )
      throw new Error(`Attachment integrity check failed for ${record.id}`);
    return bytes;
  }

  /** Runs at startup and after each session deletion. It never fails its caller. */
  async sweep(now = Date.now()): Promise<void> {
    await this.cleanUp(async () => {
      await this.ready();
      await this.assertPrivateRoot();
      this.ledger.expireAttachmentRecords(now);
      await this.deleteRemovedFiles();
      let unknown = 0;
      for (const name of await readdir(this.root)) {
        if (GENERATED_ID.test(name) && !this.ledger.attachmentRecord(name)) unknown++;
        if (!isTemporaryUpload(name)) continue;
        const path = join(this.root, name);
        const file = await statIfPresent(path);
        if (file?.isFile() && now - file.mtimeMs > READY_TTL_MS) await rm(path, { force: true });
      }
      if (unknown)
        console.warn("Attachment clean-up kept files that this ledger does not know:", unknown);
    });
  }

  /** Deletes only files whose rows this ledger deleted. Any other file may be another ledger's. */
  private async deleteRemovedFiles(): Promise<void> {
    await this.cleanUp(async () => {
      for (const id of this.ledger.removedAttachmentIds())
        await this.cleanUp(async () => {
          await rm(join(this.root, id), { force: true });
          this.ledger.forgetRemovedAttachment(id);
        });
    });
  }

  /** What could not be cleaned up stays recorded, so the next sweep tries again. */
  private async cleanUp(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      console.warn(
        "Attachment clean-up failed",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async close(): Promise<void> {
    await this.startupClean;
  }
}
