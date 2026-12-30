import { createHash } from "node:crypto";

// Version 1 mirrors ApkBlocks.java. Content-defined boundaries resynchronize
// after an insertion, even when every subsequent ZIP entry has moved.
const gear = new Uint32Array(256);
let seed = 0x9e3779b9;
for (let i = 0; i < gear.length; i++) {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  gear[i] = seed;
}

/** Each entry is a big-endian byte count followed by the SHA-256 of those exact APK bytes. */
export function apkBlocks(apk: Uint8Array): Buffer {
  const blocks: Buffer[] = [];
  let start = 0;
  let hash = 0;
  for (let i = 0; i < apk.length; i++) {
    hash = (hash << 1) + gear[apk[i]!]!;
    const size = i + 1 - start;
    if (i + 1 < apk.length && size < 2 ** 21 && (size < 2 ** 14 || hash >>> 17 !== 0)) continue;
    const length = Buffer.alloc(4);
    length.writeUInt32BE(size);
    blocks.push(
      length,
      createHash("sha256")
        .update(apk.subarray(start, i + 1))
        .digest(),
    );
    start = i + 1;
    hash = 0;
  }
  return Buffer.concat(blocks);
}
