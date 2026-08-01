import { describe, expect, test } from "bun:test";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_FILES,
  MAX_ATTACHMENT_TOTAL_BYTES,
} from "@overseer/protocol";
import { attachmentSelectionError } from "./attachment-policy.ts";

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
