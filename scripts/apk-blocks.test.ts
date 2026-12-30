import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { apkBlocks } from "./apk-blocks.ts";

test("the publisher and Android agree where to cut and hash a shifted APK", () => {
  const apk = Buffer.alloc(512 * 1024);
  let state = 12345;
  for (let i = 0; i < apk.length; i++) {
    state = Math.imul(state, 1664525) + 1013904223;
    apk[i] = state >>> 24;
  }
  const blocks = apkBlocks(apk);
  // Same input and digest as ApkBlocksTest.
  expect(createHash("sha256").update(blocks).digest("hex")).toBe(
    "475dad3aedc26a901629b92ad41e3fd285fe7d2342b5a521c67088a704a6c6d6",
  );
  expect(apkBlocks(Buffer.concat([Buffer.of(1), apk])).subarray(36)).toEqual(blocks.subarray(36));
});
