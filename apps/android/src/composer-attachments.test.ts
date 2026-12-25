import { expect, test } from "bun:test";
import { uploadProblem } from "./composer-attachments.ts";

test("a file that is not attached says whether its type or the connection is the reason", () => {
  const refused = Object.assign(new Error("Request failed"), { code: "HTTP_400" });

  expect(uploadProblem("notes.xyz", refused)).toContain("does not support this type of file");
  expect(uploadProblem("clip.mp4", new Error("Timed out"))).toBe(
    "clip.mp4 was not sent. Check the connection and try again.",
  );
});
