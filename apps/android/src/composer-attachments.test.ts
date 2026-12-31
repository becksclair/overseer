import { expect, test } from "bun:test";
import { uploadProblem } from "./composer-attachments.ts";

test("a file that is not attached says whether its type or the connection is the reason", () => {
  const refused = Object.assign(new Error("Request failed"), { code: "HTTP_415" });

  expect(uploadProblem("notes.xyz", refused)).toContain("does not support this type of file");
  expect(uploadProblem("clip.mp4", new Error("Timed out"))).toBe(
    "clip.mp4 was not sent. Check the connection and try again.",
  );
});

test("failed conversions and slow uploads give different advice", () => {
  expect(uploadProblem("21.heic", { code: "HTTP_415" })).toContain("Try a JPEG copy");
  expect(uploadProblem("21.heic", { code: "UPLOAD_TIMEOUT" })).toContain("upload timed out");
});
