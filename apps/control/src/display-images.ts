import { MAX_DISPLAY_ASSET_BYTES } from "@overseer/protocol";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveSharpModulePath } from "./image-fit.ts";

// Unprofiled WebP is sRGB. Provenance (caBX) stays in the original PNG for saving
// and sharing. Keep other colour descriptions, animation and orientation untouched.
const plainChunks = new Set([
  "IHDR",
  "PLTE",
  "IDAT",
  "tRNS",
  "sRGB",
  "caBX",
  "tEXt",
  "zTXt",
  "iTXt",
  "tIME",
  "pHYs",
]);

function plainPng(png: Buffer) {
  if (
    png.length < 33 ||
    png.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
    png.toString("ascii", 12, 16) !== "IHDR" ||
    png[24]! > 8
  )
    return false;
  // Bound the two decoded RGBA buffers independently of compressed input size.
  if (png.readUInt32BE(16) * png.readUInt32BE(20) * 4 > MAX_DISPLAY_ASSET_BYTES) return false;
  for (let offset = 8; offset + 12 <= png.length;) {
    const name = png.toString("latin1", offset + 4, offset + 8);
    offset += 12 + png.readUInt32BE(offset);
    if (name === "IEND") return offset === png.length;
    if (!plainChunks.has(name)) return false;
  }
  return false;
}

export async function losslessWebp(bytes: Uint8Array): Promise<Blob | undefined> {
  const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!plainPng(png)) return;
  if (!resolveSharpModulePath()) return;
  // Loading the native codec blocks its caller. Use the same entry point as the
  // screenshot cleanup child so a first picture cannot stall voice or chat.
  const entry = import.meta.dir.startsWith("/$bunfs/")
    ? []
    : ["--no-env-file", join(import.meta.dir, "main.ts")];
  const child = Bun.spawn([process.execPath, ...entry, "display-webp"], {
    cwd: "/",
    env: { HOME: homedir(), SKY_CUA_ROOT: process.env.SKY_CUA_ROOT },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  // Passing a whole buffer to Bun.spawn copies it synchronously. Respect pipe
  // backpressure even if the child has not finished starting.
  try {
    const chunk = 64 * 1024;
    for (let at = 0; at < png.length; at += chunk) {
      child.stdin.write(png.subarray(at, at + chunk));
      await child.stdin.flush();
    }
    await child.stdin.end();
  } catch {
    child.kill();
    await child.exited;
    return;
  }
  const result = await new Response(child.stdout).blob();
  if ((await child.exited) === 0 && result.size > 0 && result.size < png.length)
    return result.slice(0, result.size, "image/webp");
}

/** Per attachment store. Only the original is durable. A miss never stalls a display. */
export class DisplayImages {
  private readonly copies = new Map<string, Blob | undefined>();
  private readonly pending = new Map<string, Promise<void>>();
  private tail = Promise.resolve();
  private queued = 0;
  private retained = 0;

  constructor(private readonly encode = losslessWebp) {}

  get(id: string) {
    return this.copies.get(id);
  }

  prepare(id: string, size: number, read: () => Uint8Array | Promise<Uint8Array>) {
    if (this.copies.has(id)) return;
    const existing = this.pending.get(id);
    if (existing) return existing;
    if (this.queued + size > MAX_DISPLAY_ASSET_BYTES || this.pending.size >= 128) return;

    this.queued += size;
    const job = this.tail.then(async () => {
      // Let the attachment publisher finish its promise chain before starting work.
      await new Promise<void>((ready) => setImmediate(ready));
      let copy: Blob | undefined;
      try {
        copy = await this.encode(await read());
      } catch {
        // A missing file or decoder leaves the original response untouched.
      } finally {
        this.copies.set(id, copy);
        this.retained += copy?.size ?? 0;
        while (this.retained > MAX_DISPLAY_ASSET_BYTES || this.copies.size > 128) {
          const first = this.copies.keys().next().value!;
          this.retained -= this.copies.get(first)?.size ?? 0;
          this.copies.delete(first);
        }
        this.queued -= size;
        this.pending.delete(id);
      }
    });
    this.pending.set(id, job);
    this.tail = job;
    return job;
  }
}
