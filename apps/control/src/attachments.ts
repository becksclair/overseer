import { createHash, randomUUID } from "node:crypto";
import { renameSync, statSync } from "node:fs";
import { lstat, open, mkdir, readFile, readdir, readlink, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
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
import type { AttachmentRecord, Ledger } from "./ledger.ts";

const READY_TTL_MS = 60 * 60 * 1_000;
const GENERATED_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const TEMPORARY_PREFIX = ".tmp-";
const SPOOL_MARKER = ".overseer-attachment-spool-v1";
const memoryLedgerIds = new WeakMap<Ledger, string>();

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

function ledgerIdentity(ledger: Ledger, databasePath: string | undefined): string {
  if (databasePath) {
    // Same-volume moves keep the file's part. Copies (including cross-volume moves) cannot claim it.
    const { dev, ino, birthtimeNs } = statSync(databasePath, { bigint: true });
    return `file-${dev}-${ino}-${birthtimeNs}`;
  }
  let identity = memoryLedgerIds.get(ledger);
  if (!identity) {
    identity = `memory-${randomUUID()}`;
    memoryLedgerIds.set(ledger, identity);
  }
  return identity;
}

/** A reboot can renumber the volume, so only the file's inode and creation time prove ownership. */
const withoutVolume = (identity: string) => identity.replace(/^file-\d+-/, "file-");

class UnownedAttachmentSpool extends Error {
  constructor() {
    super("Attachment root is not a dedicated spool for this ledger");
  }
}

export class AttachmentStore {
  readonly root: string;
  private readonly defaultRoot: string | undefined;
  private readonly identity: string;
  private initialized: Promise<void>;

  constructor(
    root: string,
    private readonly ledger: Ledger,
    private readonly displayRoots: DisplayAssetRoots = localDisplayAssetRoots(),
  ) {
    this.root = resolve(root);
    const databasePath = ledger.database.filename;
    const durableLedger =
      databasePath && databasePath !== ":memory:" ? resolve(databasePath) : undefined;
    this.defaultRoot = durableLedger && `${durableLedger}.attachments`;
    this.identity = ledgerIdentity(ledger, durableLedger);
    this.initialized = this.initialize();
    // Observed so a failed first attempt is not an unhandled rejection; `ready()` retries it.
    this.initialized.catch(() => {});
  }

  /** Startup work; if it failed (for example on a busy ledger), the next caller retries it. */
  private ready(): Promise<void> {
    this.initialized = this.initialized.catch(() => this.initialize());
    return this.initialized;
  }

  private async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await this.assertPrivateRoot();
    const entries = await readdir(this.root, { withFileTypes: true });
    if (!entries.some(({ name }) => name === SPOOL_MARKER)) {
      // Older versions used only a UUID for committed files and .tmp-<UUID> while streaming.
      if (
        entries.some(
          (entry) =>
            !entry.isFile() || (!GENERATED_ID.test(entry.name) && !isTemporaryUpload(entry.name)),
        )
      )
        throw new UnownedAttachmentSpool();
      // The ledger's standard sidecar is the original dedicated location.
      if (this.root !== this.defaultRoot) {
        const dedicated =
          entries.length === 0
            ? this.ledger.attachmentIds().length === 0
            : await this.hasRegisteredFile(entries.map(({ name }) => name));
        // A peer may have adopted the same root after readdir.
        if (!dedicated && !(await this.hasMarker())) throw new UnownedAttachmentSpool();
      }
      try {
        // A symlink stores the entire identity in one exclusive creation. Never follow its target.
        await symlink(this.identity, join(this.root, SPOOL_MARKER));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    await this.sweepOwned(Date.now());
  }

  private async assertPrivateRoot(): Promise<void> {
    const root = await lstat(this.root);
    const uid = process.getuid?.();
    if (!root.isDirectory() || (root.mode & 0o022) !== 0 || (uid !== undefined && root.uid !== uid))
      throw new UnownedAttachmentSpool();
  }

  private async hasMarker(): Promise<boolean> {
    try {
      const marker = await readlink(join(this.root, SPOOL_MARKER));
      return withoutVolume(marker) === withoutVolume(this.identity);
    } catch (error) {
      if (!["ENOENT", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      return false;
    }
  }

  private async assertOwnedRoot(): Promise<void> {
    await this.assertPrivateRoot();
    if (!(await this.hasMarker())) throw new UnownedAttachmentSpool();
  }

  private async hasRegisteredFile(names: string[]): Promise<boolean> {
    for (const id of names) {
      if (!GENERATED_ID.test(id)) continue;
      const record = this.ledger.attachmentRecord(id);
      if (!record) continue;
      const path = join(this.root, id);
      const file = await statIfPresent(path);
      if (!file?.isFile() || file.size !== record.sizeBytes) continue;
      try {
        if (
          createHash("sha256")
            .update(await readFile(path))
            .digest("hex") === record.sha256
        )
          return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return false;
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
    const finalPath = join(this.root, id);
    const handle = await open(temporaryPath, "wx", 0o600);
    const hash = createHash("sha256");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const prefix = new Uint8Array(16);
    let prefixLength = 0;
    let sizeBytes = 0;
    let validText = true;
    let published = false;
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
      const mime =
        mediaMime(prefix.subarray(0, prefixLength), input.filename) ??
        (validText ? "text/plain" : undefined);
      if (!mime) throw new Error("Unsupported attachment type");
      await handle.sync();
      await handle.close();
      input.assertLive?.();
      const metadata: AttachmentRecord = {
        id,
        filename: safeFilename(input.filename),
        mime,
        sizeBytes,
        sha256: hash.digest("hex"),
        sessionId: input.sessionId,
        ownerId: input.ownerId,
        connectionEpoch: input.epoch,
        createdAt: Date.now(),
      };
      // Publish only inside the registering transaction: a sweep that lists the final name
      // then waits for this write, and finds the row instead of an orphan to remove.
      this.ledger.registerAttachment(metadata, () => {
        renameSync(temporaryPath, finalPath);
        published = true;
      });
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
      // A rename that ran before the transaction rolled back leaves only the final name.
      await rm(published ? finalPath : temporaryPath, { force: true });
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
    await this.assertOwnedRoot();
    this.ledger.removeReadyAttachment(id, sessionId, ownerId, epoch);
    await rm(join(this.root, id), { force: true });
  }

  async resolve(commandId: string): Promise<Array<AttachmentMetadata & { dataBase64: string }>> {
    await this.ready();
    const records = this.ledger.taskAttachmentRecords(commandId);
    const resolved = [] as Array<AttachmentMetadata & { dataBase64: string }>;
    for (const record of records) {
      const bytes = await readFile(join(this.root, record.id));
      if (
        bytes.byteLength !== record.sizeBytes ||
        createHash("sha256").update(bytes).digest("hex") !== record.sha256
      )
        throw new Error(`Attachment integrity check failed for ${record.id}`);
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

  async sweep(now = Date.now()): Promise<void> {
    await this.ready();
    await this.sweepOwned(now);
  }

  private async sweepOwned(now: number): Promise<void> {
    await this.assertOwnedRoot();
    const entries = await readdir(this.root, { withFileTypes: true });
    this.ledger.expireAttachmentRecords(now);
    const retained = new Set(this.ledger.attachmentIds());
    for (const entry of entries) {
      const path = join(this.root, entry.name);
      if (!entry.isFile()) continue;
      if (isTemporaryUpload(entry.name)) {
        const file = await statIfPresent(path);
        if (file?.isFile() && now - file.mtimeMs > READY_TTL_MS) await rm(path, { force: true });
      } else if (GENERATED_ID.test(entry.name) && !retained.has(entry.name))
        await rm(path, { force: true });
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.ready();
    await this.assertOwnedRoot();
    const ids = this.ledger
      .attachmentIds()
      .filter((id) => this.ledger.attachmentRecord(id)?.sessionId === sessionId);
    for (const id of ids) await rm(join(this.root, id), { force: true });
  }

  async close(): Promise<void> {
    try {
      await this.ready();
    } catch (error) {
      if (!(error instanceof UnownedAttachmentSpool)) throw error;
    }
  }
}
