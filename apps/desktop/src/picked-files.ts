import { open, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { AttachmentMetadata } from "@overseer/protocol";
import { attachmentSelectionError, uploadedAttachment } from "./attachment-policy.ts";

/** The connection of a window, to which an upload belongs. */
export type UploadConnection = { sessionId: string; connectionEpoch: number };
/** What the window may know of a file. Its path stays in the main process. */
export type PickedFile = {
  uploadId: string;
  filename: string;
  /** Without an attachment, a file that is ready is uploaded with its message. */
  state: "uploading" | "ready" | "failed" | "missing";
  sizeBytes?: number;
  percent?: number;
  attachment?: AttachmentMetadata;
  error?: string;
} & Partial<UploadConnection>;

type Answer =
  | { available: true; body: unknown }
  | { available: false; reason: string; status?: number };
/** The daemon does not take this file. */
const isRefusal = (status = 0) => status >= 400 && status < 500 && status !== 403;
/**
 * It can also answer that the connection is over, or that it is busy. That passes, or this
 * connection ends. If neither happens, the file must not hold up its message for ever. A short
 * overload is no reason to ask the owner for the file again. Between two tries that are far apart it
 * may have worked, so that time counts only in part. It has to count, because the outbox can wait
 * for so long each time.
 */
const MAX_UNSETTLED = { times: 3, ms: 30_000, gapMs: 15_000 };
const reasonOf = (error: unknown) =>
  error instanceof Error ? error.message : "This file cannot be used";

/**
 * The files that the owner picked in each window. An upload is good for one connection only, so a
 * file can be uploaded again over the next one for as long as the app runs.
 */
export function createPickedFiles(options: {
  /** The connection of this window now, as a new object for each connection. */
  connection(windowId: number): UploadConnection | undefined;
  upload(
    windowId: number,
    connection: UploadConnection,
    path: string,
    sizeBytes: number,
    progress: (bytes: number) => void,
  ): Promise<Answer>;
}) {
  type Picked = {
    windowId: number;
    path: string;
    /** How often and for how long the daemon left it open over this connection. */
    unsettled?: { connection: UploadConnection; times: number; ms: number; at: number };
  };
  const picked = new Map<string, Picked>();

  return {
    /** Notes a file that the owner has just picked, and returns its ID. */
    add(windowId: number, path: string): PickedFile {
      const uploadId = crypto.randomUUID();
      picked.set(uploadId, { windowId, path });
      return { uploadId, filename: basename(path), state: "uploading" };
    },
    /** Uploads a file over the connection of now. */
    async upload(
      windowId: number,
      uploadId: string,
      publish?: (file: PickedFile) => void,
    ): Promise<PickedFile> {
      const file = picked.get(uploadId);
      if (file?.windowId !== windowId) return { uploadId, filename: "", state: "missing" };
      const { path } = file;
      const known = { uploadId, filename: basename(path) };
      const details = await stat(path).catch(() => undefined);
      if (!details) return { ...known, state: "missing" };
      const sizeBytes = details.size;
      const failed = (error: string): PickedFile => ({
        ...known,
        sizeBytes,
        state: "failed",
        error,
      });
      const problem = attachmentSelectionError([{ size: sizeBytes, isFile: details.isFile() }]);
      if (problem) return failed(problem);
      try {
        await (await open(path)).close();
      } catch (error) {
        return failed(reasonOf(error));
      }

      const waiting: PickedFile = { ...known, sizeBytes, state: "ready" };
      const connection = options.connection(windowId);
      if (!connection) return waiting;
      let percent = 0;
      const answer = await options.upload(windowId, connection, path, sizeBytes, (sent) => {
        const next = Math.floor((sent * 100) / sizeBytes);
        if (next <= percent) return;
        percent = next;
        publish?.({ ...known, state: "uploading", sizeBytes, percent });
      });
      if (!answer.available) {
        const { status, reason } = answer;
        if (options.connection(windowId) !== connection || status === undefined) return waiting;
        if (status === 507) return failed("The computer needs more disk space");
        if (isRefusal(status)) return failed(reason);
        const at = Date.now();
        const before =
          file.unsettled?.connection === connection ? file.unsettled : { times: 0, ms: 0, at };
        const times = before.times + 1;
        // The owner's clock can be set back meanwhile.
        const ms = before.ms + Math.min(Math.max(at - before.at, 0), MAX_UNSETTLED.gapMs);
        file.unsettled = { connection, times, ms, at };
        const isOver = times >= MAX_UNSETTLED.times && ms >= MAX_UNSETTLED.ms;
        return isOver ? failed(reason) : waiting;
      }
      file.unsettled = undefined;
      try {
        const { sessionId, connectionEpoch } = connection;
        const attachment = uploadedAttachment(answer.body);
        return { ...waiting, attachment, sessionId, connectionEpoch };
      } catch (error) {
        return failed(reasonOf(error));
      }
    },
  };
}
