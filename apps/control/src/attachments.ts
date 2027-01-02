import { readableConversation } from "./main-conversation.ts";
import { pictureAsset, pictureFile, picturePath } from "./picture-files.ts";
import { createHash, randomUUID } from "node:crypto";
import { linkSync, renameSync } from "node:fs";
import { lstat, open, mkdir, readFile, readdir, rm, statfs, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { OperatorUploads } from "@overseer/operator-contract";
import {
  localDisplayAssetRoots,
  importDisplayAsset,
  type DisplayAssetImport,
  mediaMime,
  safeFilename,
  sessionAssetResponse,
  type DisplayAssetRoots,
} from "./display-assets.ts";
import { MAX_ATTACHMENT_BYTES, type AttachmentMetadata } from "@overseer/protocol";
import { DisplayImages } from "./display-images.ts";
import { isHeic } from "./heic.ts";
import { pdfTextStream } from "./public-web-pdf.ts";
import { photoCopy, fitImage, assertBrainPicture } from "./image-fit.ts";
import type { AttachmentRecord, Ledger } from "./ledger.ts";
import { assertSize, MAX_FILE_BYTES, PAGE_CHARS, uploadReference } from "./worker-files.ts";

const PART_TTL_MS = 48 * 60 * 60_000;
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

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** What the name of a HEIC photo ends in where the JPEG stands in for it. */
const STAND_IN = ".jpg";
/** Smaller photos may get a larger JPEG than they are themselves. */
const STAND_IN_BYTES = 256 * 1024;
/** The file name of a kept photo says what it must contain. */
const keptName = (id: string, heic: Uint8Array) => `${id}.${sha256(heic)}.heic`;
/** What a kept photo is called, going by the name of its stand-in. */
const original = (filename: string) => ({
  filename: filename.slice(0, -STAND_IN.length),
  mime: "image/heic",
});

const standIn = async (heic: Uint8Array) => {
  const maxBytes = Math.max(heic.byteLength, STAND_IN_BYTES);
  try {
    const copy = await photoCopy(heic, { maxBytes });
    if (!copy) throw new Error("No displayable picture");
    return copy.bytes;
  } catch (error) {
    console.warn("HEIC conversion failed", error instanceof Error ? error.message : String(error));
    throw new UnsupportedAttachmentError("Could not convert the HEIC photo", { cause: error });
  }
};

export class UnsupportedAttachmentError extends Error {}
export class AttachmentSpaceError extends Error {}

export class AttachmentStore {
  readonly root: string;
  private readonly images = new DisplayImages();
  private initialized: Promise<void>;
  private readonly startupClean: Promise<void>;

  constructor(
    root: string,
    private readonly ledger: Ledger,
    private readonly displayRoots: DisplayAssetRoots = localDisplayAssetRoots(),
    private readonly reserveBytes = 1024 ** 3,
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

  // A phone can finish the bytes while the chat socket is closed. Only the ordinary
  // authenticated message submission binds them to a session and a connection.
  private writing = new Map<
    string,
    { reader: ReadableStreamDefaultReader<Uint8Array>; done: Promise<void> }
  >();

  private async checkSpace(bytes: number) {
    // The ledger, photos and extracted video frames all need space on this disk.
    const disk = await statfs(this.root);
    if (bytes + this.reserveBytes > disk.bavail * disk.bsize)
      throw new AttachmentSpaceError("Not enough disk space for this attachment");
  }

  private part(owner: string, transfer: string) {
    return join(this.root, ".part-" + sha256(Buffer.from(JSON.stringify([owner, transfer]))));
  }

  async partSize(owner: string, transfer: string) {
    await this.ready();
    const path = this.part(owner, transfer);
    return ((await statIfPresent(path + ".done")) ?? (await statIfPresent(path)))?.size ?? 0;
  }

  async appendPart(
    owner: string,
    transfer: string,
    offset: number,
    body: ReadableStream<Uint8Array> | null,
    total?: number,
  ) {
    await this.ready();
    const path = this.part(owner, transfer);
    if (!body) throw new Error("Missing upload part");
    // A mobile connection can disappear without closing. Stop its read, then let its
    // last write finish before checking the byte position of the replacement.
    const previous = this.writing.get(path);
    if (previous) {
      void previous.reader.cancel().catch(() => {});
      await previous.done;
      if (this.writing.has(path)) throw new Error("Upload is busy");
    }
    const reader = body.getReader();
    const closed = Promise.withResolvers<void>();
    this.writing.set(path, { reader, done: closed.promise });
    try {
      if (await statIfPresent(path + ".done")) throw new Error("Upload is complete");
      await using handle = await open(path, "a", 0o600);
      const start = (await handle.stat()).size;
      if (start !== offset) throw new Error("Resume from the current offset");
      await this.checkSpace(Math.max(0, (total ?? 0) - start));
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        await handle.writeFile(value);
      }
      await handle.sync();
      return (await handle.stat()).size;
    } catch (error) {
      if (
        error instanceof AttachmentSpaceError ||
        (error as NodeJS.ErrnoException).code === "ENOSPC"
      ) {
        await rm(path, { force: true });
        throw new AttachmentSpaceError("Not enough disk space for this attachment", {
          cause: error,
        });
      }
      throw error;
    } finally {
      reader.releaseLock();
      this.writing.delete(path);
      closed.resolve();
    }
  }

  async dropParts(owner: string, transfer: string) {
    const path = this.part(owner, transfer);
    await Promise.all([path, path + ".done"].map((name) => rm(name, { force: true })));
  }

  async fromParts(input: {
    sessionId: string;
    ownerId: string;
    epoch: number;
    filename: string;
    transfer: string;
    expectedHash: string;
  }) {
    await this.ready();
    const path = this.part(input.ownerId, input.transfer);
    const sealed = path + ".done";
    if (this.writing.has(path)) throw new Error("Upload is busy");
    if (!input.expectedHash) throw new Error("Missing file checksum");
    if (!(await statIfPresent(sealed))) renameSync(path, sealed);
    const file = Bun.file(sealed);
    return this.upload({ ...input, body: file.stream(), sealed, contentLength: file.size });
  }

  async upload(input: {
    sealed?: string;
    sessionId: string;
    ownerId: string;
    epoch: number;
    body: ReadableStream<Uint8Array> | null;
    filename: string;
    contentLength?: number;
    expectedHash?: string;
    assertLive?: () => void;
    onProgress?: () => void;
  }): Promise<AttachmentMetadata> {
    await this.ready();
    if (!input.body) throw new Error("Attachment body is required");
    if (input.contentLength && !input.sealed) await this.checkSpace(input.contentLength);
    const id = randomUUID();
    const temporaryPath = join(this.root, `${TEMPORARY_PREFIX}${id}`);
    const temporaryHeic = join(this.root, `${TEMPORARY_PREFIX}${randomUUID()}`);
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
        if (sizeBytes > MAX_ATTACHMENT_BYTES)
          throw new Error("Attachment size cannot be represented exactly");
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
        if (!input.sealed) await handle.writeFile(bytes);
        input.onProgress?.();
      }
      if (input.contentLength !== undefined && sizeBytes !== input.contentLength)
        throw new Error("Attachment transfer was incomplete");
      if (validText)
        try {
          if (decoder.decode().includes("\0")) validText = false;
        } catch {
          validText = false;
        }
      const digest = hash.digest("hex");
      if (input.expectedHash && input.expectedHash !== digest)
        throw new Error("Attachment integrity check failed");
      const start = prefix.subarray(0, prefixLength);
      // No app can show a HEIC photo and no model reads one, so a JPEG stands in for it. It is no
      // larger, because the owner's app counted the photo itself. The photo is kept beside it.
      const heic = isHeic(start) ? await readFile(input.sealed ?? temporaryPath) : undefined;
      const jpeg = heic && (await standIn(heic));
      if (jpeg) {
        await handle.truncate(0);
        await handle.write(jpeg, 0, jpeg.byteLength, 0);
        sizeBytes = jpeg.byteLength;
        await writeFile(temporaryHeic, heic, { mode: 0o600, flush: true });
      }
      const mime = jpeg
        ? "image/jpeg"
        : (mediaMime(start, input.filename) ?? (validText ? "text/plain" : undefined));
      if (!mime) throw new UnsupportedAttachmentError("Unsupported attachment type");
      await handle.sync();
      await handle.close();
      if (input.sealed && !jpeg) {
        // Reconnecting can bind the same immutable bytes without another copy.
        await rm(temporaryPath);
        linkSync(input.sealed, temporaryPath);
      }
      input.assertLive?.();
      const metadata: AttachmentRecord = {
        id,
        filename: jpeg
          ? safeFilename(input.filename).slice(0, 200 - STAND_IN.length) + STAND_IN
          : safeFilename(input.filename),
        mime,
        sizeBytes,
        sha256: jpeg ? sha256(jpeg) : digest,
        sessionId: input.sessionId,
        ownerId: input.ownerId,
        connectionEpoch: input.epoch,
        createdAt: Date.now(),
      };
      // The row comes first: a crash after it leaves a row and temporary files, which expire. Nothing
      // may wait between these steps, or a session deleted meanwhile leaves its files behind.
      this.ledger.registerAttachment(metadata);
      registered = true;
      if (jpeg) renameSync(temporaryHeic, join(this.root, keptName(id, heic)));
      renameSync(temporaryPath, join(this.root, id));
      if (mime === "image/png")
        void this.images.prepare(id, sizeBytes, () => readFile(join(this.root, id)));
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
      await rm(temporaryHeic, { force: true });
      if (registered)
        await this.cleanUp(async () => {
          await this.removeKept(id);
          this.ledger.removeReadyAttachment(id, input.sessionId, input.ownerId, input.epoch);
        });
      if ((error as NodeJS.ErrnoException).code === "ENOSPC")
        throw new AttachmentSpaceError("Not enough disk space for this attachment", {
          cause: error,
        });
      throw error;
    } finally {
      reader.releaseLock();
    }
  }

  importDisplayAsset(input: DisplayAssetImport) {
    return importDisplayAsset(this.ledger, this.displayRoots, input, this.images);
  }

  async assetResponse(
    sessionId: string,
    id: string,
    range: string | null,
    imageCache?: { ifNoneMatch: string | null },
    webp = false,
    gallery = false,
  ) {
    await this.ready();
    return sessionAssetResponse(
      this.ledger,
      this.root,
      sessionId,
      id,
      range,
      imageCache,
      webp ? this.images : undefined,
      gallery,
    );
  }

  async remove(id: string, sessionId: string, ownerId: string, epoch: number): Promise<void> {
    await this.ready();
    this.ledger.removeReadyAttachment(id, sessionId, ownerId, epoch);
    await this.deleteRemovedFiles();
  }

  /** Open only what the model asked for. Keep both the original and the rest of the text on disk. */
  async openForBrain(
    records: readonly AttachmentRecord[],
    { file, offset = 0, signal, budget }: Parameters<OperatorUploads["open"]>[0],
  ) {
    const selected = records.filter(({ id }) => !file || uploadReference(id) === file);
    if (!selected.length) throw new Error("Choose a reference from this message.");
    if (offset && !file) throw new Error("Give the file reference with its offset.");
    const files: Awaited<ReturnType<OperatorUploads["open"]>> = [];
    // The operator checks the complete, fenced request against the live model context as well.
    const length = Math.min(PAGE_CHARS, Math.floor(budget / selected.length));
    if (length < 2) throw new Error("No room left for this page in the current context.");
    for (const { id, filename, mime, sizeBytes } of selected) {
      if (mime.startsWith("video/") || mime.startsWith("audio/")) continue;
      const path = join(this.root, id);
      let bytes: Buffer;
      let type: string;
      let next: number | undefined;
      if (mime.startsWith("image/")) {
        const fitted = await fitImage({
          path,
          sizeBytes,
          mimeType: mime,
          purpose: "brain_attachment",
        });
        assertBrainPicture(fitted);
        bytes = Buffer.from(fitted.bytes);
        type = fitted.mimeType;
      } else {
        const pdf = mime === "application/pdf" ? pdfTextStream(path, signal) : undefined;
        const stream = pdf?.stdout ?? Bun.file(path).stream();
        let skip = offset;
        let text = "";
        try {
          const decoder = new TextDecoder();
          for await (const chunk of stream) {
            signal?.throwIfAborted();
            const decoded = decoder.decode(chunk, { stream: true });
            text += decoded.slice(skip);
            skip = Math.max(0, skip - decoded.length);
            if (text.length > length) break;
          }
          if (text.length > length) {
            // A continuation must never split a UTF-16 surrogate pair.
            const end = /[\uD800-\uDBFF]/.test(text[length - 1]!) ? length - 1 : length;
            next = offset + end;
            text = text.slice(0, end);
          } else if (pdf && (await pdf.exited) !== 0) throw new Error("Could not read this PDF.");
        } finally {
          if (pdf && pdf.exitCode === null) pdf.kill();
        }
        if (!text || (pdf && !text.trim() && !next))
          throw new Error("No readable text here. The PDF may be a scan.");
        bytes = Buffer.from(pdf ? "Extracted PDF text only (images omitted):\n" + text : text);
        type = "text/plain";
      }
      files.push({
        filename,
        mime: type,
        sizeBytes: bytes.length,
        dataBase64: bytes.toString("base64"),
        sha256: sha256(bytes),
        reference: uploadReference(id),
        next,
      });
    }
    return files;
  }

  async resolve(
    records: readonly AttachmentRecord[],
  ): Promise<Array<AttachmentMetadata & { dataBase64: string }>> {
    if (!records.length) return [];
    await this.ready();
    const resolved = [] as Array<AttachmentMetadata & { dataBase64: string }>;
    let left = MAX_FILE_BYTES;
    for (const record of records) {
      // Only legacy transports need buffers. A larger file still gets a notice.
      if (record.sizeBytes > left) continue;
      // Recordings stay on disk. They are named separately to the operator.
      if (record.mime.startsWith("video/") || record.mime.startsWith("audio/")) continue;
      left -= record.sizeBytes;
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

  /** A submitted file can be watched in place, without a second copy of the original. */
  async submittedPath(sessionId: string, id: string) {
    const record = this.ledger.attachmentRecord(id);
    if (record?.sessionId !== sessionId || !record.boundCommandId) return;
    await this.ready();
    return { path: join(this.root, record.id), ...record };
  }

  sharesPictures(viewer: string, from: string) {
    if (viewer === from) return true;
    const { conversation, database } = this.ledger;
    const id = readableConversation(database, viewer);
    return (
      !!id &&
      id === readableConversation(database, from) &&
      conversation.isWithheld(from) === false &&
      conversation.isWithheld(viewer) === false
    );
  }

  async picture(sessionId: string, id: string, gallery = false) {
    const path = picturePath(this.root, sessionId, id);
    if (!path) return;
    // A follow-up may come from another part of the same conversation, e.g. a call.
    if (!(await Bun.file((await pictureAsset(path)).path).exists())) {
      const job = id.slice("picture-".length, id.lastIndexOf("-"));
      const prior = Bun.file(join(this.root, "picture-jobs", job + ".json"));
      if (!(await prior.exists())) return;
      const { sessionId: from } = await prior.json();
      if (!this.sharesPictures(sessionId, from)) return;
      sessionId = from;
    }
    return pictureFile(this.root, sessionId, id, gallery);
  }

  /**
   * A file the owner sent with a message of this session. A HEIC photo comes as the JPEG that apps
   * and models can show, or as the owner's own file if the caller wants it `asSent`.
   */
  async submitted(sessionId: string, id: string, asSent = false, limit = MAX_FILE_BYTES) {
    const picture = await this.picture(sessionId, id);
    if (picture) return picture;
    const record = await this.submittedPath(sessionId, id);
    if (!record) return;
    const { filename, mime } = record;
    if (asSent)
      for (const name of await this.kept(id)) {
        const bytes = await readFile(join(this.root, name));
        if (keptName(id, bytes) !== name)
          throw new Error(`Attachment integrity check failed for ${id}`);
        return { ...original(filename), bytes };
      }
    // Only the worker bridge needs a buffer. Check its existing limit before allocating one.
    assertSize(record.sizeBytes, limit);
    return { filename, mime, bytes: await this.bytes(record) };
  }

  /**
   * Uploads the files of a message again, as the owner sent them, for another command to bring.
   * Returns their IDs. Unused copies expire like any upload that nothing brought.
   */
  async copy(
    message: { sessionId: string; attachments: readonly AttachmentMetadata[] },
    to: { sessionId: string; ownerId: string; epoch: number },
  ): Promise<string[]> {
    const copies: string[] = [];
    for (const { id } of message.attachments) {
      const file = await this.submittedPath(message.sessionId, id);
      if (!file) throw new Error("A file of that message is gone");
      const [heic] = file.mime === "image/jpeg" ? await this.kept(id) : [];
      const source = Bun.file(heic ? join(this.root, heic) : file.path);
      const copy = await this.upload({
        ...to,
        filename: heic ? original(file.filename).filename : file.filename,
        body: source.stream(),
        contentLength: source.size,
        expectedHash: heic ? heic.split(".")[1] : file.sha256,
      });
      copies.push(copy.id);
    }
    return copies;
  }

  /** Names files as the owner sent them: a HEIC photo itself, not the JPEG that stands in for it. */
  async describeSent(files: readonly AttachmentMetadata[]) {
    const described: OperatorUploads["files"][number][] = [];
    if (files.length) await this.ready();
    for (const { id, filename, mime, sizeBytes, sha256: expected } of files) {
      if (!mime.startsWith("video/") && !mime.startsWith("audio/")) {
        const digest = createHash("sha256");
        for await (const bytes of Bun.file(join(this.root, id)).stream()) digest.update(bytes);
        if (digest.digest("hex") !== expected) throw new Error("Attachment integrity check failed");
      }
      const reference = uploadReference(id);
      const [name] = await this.kept(id);
      if (name) {
        const { size } = await lstat(join(this.root, name));
        described.push({ reference, ...original(filename), sizeBytes: size });
      } else described.push({ reference, filename, mime, sizeBytes });
    }
    return described;
  }

  private async kept(id: string) {
    return (await readdir(this.root)).filter((name) => name.startsWith(`${id}.`));
  }

  private async removeKept(id: string) {
    for (const name of await this.kept(id)) await rm(join(this.root, name), { force: true });
  }

  private async bytes(record: AttachmentRecord) {
    const bytes = await readFile(join(this.root, record.id));
    if (bytes.byteLength !== record.sizeBytes || sha256(bytes) !== record.sha256)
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
        const part = /^\.part-[0-9a-f]{64}(?:\.done)?$/.test(name);
        if (!part && !isTemporaryUpload(name)) continue;
        const path = join(this.root, name);
        const file = await statIfPresent(path);
        if (file?.isFile() && now - file.mtimeMs > (part ? PART_TTL_MS : READY_TTL_MS))
          await rm(path, { force: true });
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
          await this.removeKept(id);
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
