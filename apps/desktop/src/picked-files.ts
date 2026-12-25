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
  attachment?: AttachmentMetadata;
  error?: string;
} & Partial<UploadConnection>;

type Answer =
  | { available: true; body: unknown }
  | { available: false; reason: string; status?: number };
/** The daemon does not take this file. Anything else is about the connection. */
const isRefusal = (status = 0) => status >= 400 && status < 500 && status !== 403;
const reasonOf = (error: unknown) =>
  error instanceof Error ? error.message : "This file cannot be used";

/**
 * The files that the owner picked in each window. An upload is good for one connection only, so a
 * file can be uploaded again over the next one for as long as the app runs.
 */
export function createPickedFiles(options: {
  /** The connection of this window now, as a new object for each connection. */
  connection(windowId: number): UploadConnection | undefined;
  upload(windowId: number, connection: UploadConnection, path: string): Promise<Answer>;
}) {
  const picked = new Map<string, { windowId: number; path: string }>();

  return {
    /** Notes a file that the owner has just picked, and returns its ID. */
    add(windowId: number, path: string): PickedFile {
      const uploadId = crypto.randomUUID();
      picked.set(uploadId, { windowId, path });
      return { uploadId, filename: basename(path), state: "uploading" };
    },
    /** Uploads a file over the connection of now. */
    async upload(windowId: number, uploadId: string): Promise<PickedFile> {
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
      const answer = await options.upload(windowId, connection, path);
      if (!answer.available) {
        const isLost = options.connection(windowId) !== connection || !isRefusal(answer.status);
        return isLost ? waiting : failed(answer.reason);
      }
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
