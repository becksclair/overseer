import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { resolveSharpModulePath } from "./image-fit.ts";

type Rgb = { r: number; g: number; b: number };
type Chain = {
  composite(layers: { input: Buffer; left: number; top: number }[]): Chain;
  rotate(degrees?: number): Chain;
  removeAlpha(): Chain;
  withExif(exif: Record<string, Record<string, string>>): Chain;
  withMetadata(options: { orientation: number }): Chain;
  png(): Chain;
  gif(): Chain;
  jpeg(options?: { quality: number }): Chain;
  extract(box: { left: number; top: number; width: number; height: number }): Chain;
  stats(): Promise<{ channels: { mean: number }[] }>;
  metadata(): Promise<{
    format: string;
    width: number;
    height: number;
    orientation?: number;
    exif?: Buffer;
  }>;
  toBuffer(): Promise<Buffer<ArrayBuffer>>;
};
type Create = {
  width: number;
  height: number;
  channels: 3 | 4;
  background: Rgb & { alpha?: number };
};
type Sharp = (input: Uint8Array | { create: Create }) => Chain;

const module = resolveSharpModulePath();
export const sharp = module
  ? (createRequire(join(module, "package.json"))(module) as Sharp)
  : undefined;

/** Whether this computer can decode HEIC. */
export const decodesHeic = process.platform === "darwin" || existsSync("/usr/bin/heif-dec");

const RED = { r: 224, g: 0, b: 0 };
const BLUE = { r: 0, g: 0, b: 224 };

/** A made-up phone photo: stored on its side, red on top when seen upright, with a location. */
export async function phonePhoto(width: number, height: number) {
  const plain = (background: Rgb, down: number) =>
    sharp!({ create: { width, height: down, channels: 3, background } }).png();
  const top = await plain(RED, height / 2).toBuffer();
  const upright = await plain(BLUE, height)
    .composite([{ input: top, left: 0, top: 0 }])
    .toBuffer();
  return sharp!(upright)
    .rotate(270)
    .withExif({ IFD3: { GPSLatitudeRef: "N", GPSLatitude: "51/1 30/1 0/1" } })
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 90 })
    .toBuffer();
}

/** What a picture looks like without its stored orientation, and whether it hides anything. */
export async function lookOf(bytes: Uint8Array) {
  const { format, width, height, orientation, exif } = await sharp!(bytes).metadata();
  const [r, , b] = (
    await sharp!(
      await sharp!(bytes).extract({ left: 0, top: 0, width, height: 8 }).png().toBuffer(),
    ).stats()
  ).channels.map(({ mean }) => mean);
  return { format, width, height, orientation, exif: exif?.length, redOnTop: r! > 150 && b! < 90 };
}

/** The same kind of photo as HEIC, 64 × 96 when seen upright. */
export const HEIC_PHOTO = Buffer.from(
  "AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAA3dtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAADRpbG9jAAAAAERAAAIAAQAAAAADmwABAAAAAAAAAIwAAgAAAAAEJwABAAAAAAAAAPoAAAA4aWluZgAAAAAAAgAAABVpbmZlAgAAAAABAABodmMxAAAAABVpbmZlAgAAAQACAABFeGlmAAAAAA5waXRtAAAAAAABAAACtmlwcnAAAAKWaXBjbwAAAHVodmNDAQNwAAAAkAAAAAAAHvAA/P34+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAHroCQGEAAQAoQgEBA3AAAAMAkAAAAwAAAwAeoDCBBZbqSSmubAgAAAMAyAAAAwAIQGIAAQAHRAHBcrAiQAAAAexjb2xycHJvZgAAAeBsY21zBCAAAG1udHJSR0IgWFlaIAfiAAMAFAAJAA4AHWFjc3BNU0ZUAAAAAHNhd3NjdHJsAAAAAAAAAAAAAAAAAAD21gABAAAAANMtaGFuZHnpv1ZaPgG2gyOFVUb3T6oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACmRlc2MAAAD8AAAAJGNwcnQAAAEgAAAAInd0cHQAAAFEAAAAFGNoYWQAAAFYAAAALHJYWVoAAAGEAAAAFGdYWVoAAAGYAAAAFGJYWVoAAAGsAAAAFHJUUkMAAAHAAAAAIGdUUkMAAAHAAAAAIGJUUkMAAAHAAAAAIG1sdWMAAAAAAAAAAQAAAAxlblVTAAAACAAAABwAcwBSAEcAQm1sdWMAAAAAAAAAAQAAAAxlblVTAAAABgAAABwAQwBDADAAAFhZWiAAAAAAAAD21gABAAAAANMtc2YzMgAAAAAAAQw/AAAF3f//8yYAAAeQAAD9kv//+6H///2iAAAD3AAAwHFYWVogAAAAAAAAb6AAADjyAAADj1hZWiAAAAAAAABilgAAt4kAABjaWFlaIAAAAAAAACSgAAAPhQAAtsRwYXJhAAAAAAADAAAAAmZpAADypwAADVkAABPQAAAKWwAAABRpc3BlAAAAAAAAAGAAAABAAAAAEHBpeGkAAAAAAwgICAAAAAlpcm90AwAAABhpcG1hAAAAAAAAAAEAAQWBAgMEhQAAABppcmVmAAAAAAAAAA5jZHNjAAIAAQABAAABjm1kYXQAAACIKAGvCeDjSJtRH//+GHh//1jn0P9NBMHmTz/+usYr+6+aP/Uv42W4ltoG3x/LthUt0KAQtgob15wTFnzt7F3e2p1U85+cNS3iMzYKGW8lfKUwneIECl6xPn/9K2eVUm9ZWswH67QNoXnTkJyoA28DWN7FvJbZ8N1eeH3mwmNWPUy/hI/yTXXgmwAAAABJSSoACAAAAAcAEgEDAAEAAAAGAAAAGgEFAAEAAABiAAAAGwEFAAEAAABqAAAAKAEDAAEAAAACAAAAEwIDAAEAAAABAAAAaYcEAAEAAAByAAAAJYgEAAEAAADAAAAAAAAAADhjAADoAwAAOGMAAOgDAAAGAACQBwAEAAAAMDIxMAGRBwAEAAAAAQIDAACgBwAEAAAAMDEwMAGgAwABAAAA//8AAAKgBAABAAAAYAAAAAOgBAABAAAAQAAAAAAAAAACAAEAAgACAAAATgAAAAIABQADAAAA3gAAAAAAAAAzAAAAAQAAAB4AAAABAAAAAAAAAAEAAAA=",
  "base64",
);
