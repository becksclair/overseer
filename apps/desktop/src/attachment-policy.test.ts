import { describe, expect, test } from "bun:test";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_FILES,
  MAX_ATTACHMENT_TOTAL_BYTES,
} from "@overseer/protocol";
import {
  attachmentSelectionError,
  attachmentUploadHeaders,
  composerSendBlock,
  uploadedAttachment,
} from "./attachment-policy.ts";

describe("desktop attachment selection", () => {
  test("accepts the boundary limits", () => {
    expect(
      attachmentSelectionError([
        { size: MAX_ATTACHMENT_BYTES, isFile: true },
        { size: MAX_ATTACHMENT_TOTAL_BYTES - MAX_ATTACHMENT_BYTES, isFile: true },
      ]),
    ).toBeUndefined();
  });

  test("rejects too many, oversized, aggregate-oversized, and non-file selections", () => {
    expect(
      attachmentSelectionError(
        Array.from({ length: MAX_ATTACHMENT_FILES + 1 }, () => ({ size: 1, isFile: true })),
      ),
    ).toContain("at most 5");
    expect(attachmentSelectionError([{ size: MAX_ATTACHMENT_BYTES + 1, isFile: true }])).toContain(
      "10 MiB",
    );
    expect(
      attachmentSelectionError([
        { size: MAX_ATTACHMENT_BYTES, isFile: true },
        { size: MAX_ATTACHMENT_BYTES, isFile: true },
        { size: 1, isFile: true },
      ]),
    ).toContain("20 MiB");
    expect(attachmentSelectionError([{ size: 1, isFile: false }])).toContain("must be a file");
    expect(
      attachmentSelectionError([{ size: 1, isFile: true }], {
        count: MAX_ATTACHMENT_FILES,
        sizeBytes: 1,
      }),
    ).toContain("at most 5");
    expect(
      attachmentSelectionError([{ size: 1, isFile: true }], {
        count: 1,
        sizeBytes: MAX_ATTACHMENT_TOTAL_BYTES,
      }),
    ).toContain("20 MiB");
  });
});

describe("desktop attachment upload headers", () => {
  test.each(["まとめ.md", "🌤.txt", "café.txt", "100% done & more.txt", "plain.md"])(
    "carries %s through the encoded filename header",
    (filename) => {
      const headers = new Headers(
        attachmentUploadHeaders({ clientId: "desktop:1", connectionEpoch: 3, filename }),
      );
      expect(decodeURIComponent(headers.get("x-filename-encoded")!)).toBe(filename);
      expect(headers.has("x-filename")).toBe(false);
      expect(headers.get("x-client-id")).toBe("desktop:1");
      expect(headers.get("x-connection-epoch")).toBe("3");
      expect(headers.get("content-type")).toBe("application/octet-stream");
    },
  );
});

describe("desktop composer send block", () => {
  const ready = { state: "ready" } as const;

  test("allows a text-only draft and one whose files are all ready", () => {
    expect(composerSendBlock([])).toBeUndefined();
    expect(composerSendBlock([ready, ready])).toBeUndefined();
  });

  test.each([
    ["uploading", "Wait for attachments"],
    ["failed", "Remove failed attachments"],
    ["missing", "Add missing files again"],
  ] as const)("blocks a file that is %s instead of sending without it", (state, reason) => {
    expect(composerSendBlock([ready, { state }])).toContain(reason);
  });
});

describe("desktop upload response", () => {
  const attachment = {
    id: "a",
    filename: "まとめ.md",
    mime: "text/plain" as const,
    sizeBytes: 1,
    sha256: "0".repeat(64),
  };

  test("reads the attachment the daemon returned", () => {
    expect(uploadedAttachment({ attachment })).toEqual(attachment);
  });

  test("never reads a response without a usable ID as ready", () => {
    for (const body of [
      undefined,
      {},
      { attachment: { ...attachment, id: "" } },
      { attachment: { ...attachment, id: undefined } },
    ])
      expect(() => uploadedAttachment(body)).toThrow("no usable attachment");
  });
});
