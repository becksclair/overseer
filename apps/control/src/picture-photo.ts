import { heicGainMap } from "./heic.ts";
import { correct, type corrections, upright } from "./picture-pixels.ts";
import type { z } from "zod";

type Adjustments = z.infer<typeof corrections>;
type Size = { width: number; height: number };
const EXIF = "Exif\0\0";
const XMP = "http://ns.adobe.com/xap/1.0/\0";
const MPF = "MPF\0";
const ISO_GAIN = "urn:iso:std:iso:ts:21496:-1";
const starts = (part: Buffer, name: string) => part.toString("latin1", 4, 4 + name.length) === name;

// Keep the original application records, including split ICC, extended XMP, IPTC and comments.
// JFIF and Adobe colour transforms describe the encoder's pixels and come from the new JPEG.
function records(bytes: Buffer) {
  const parts: Buffer[] = [];
  for (let i = 2; i + 4 <= bytes.length && bytes[i] === 255;) {
    const type = bytes[i + 1]!;
    if (type === 0xda || type === 0xd9) break;
    const end = i + 2 + bytes.readUInt16BE(i + 2);
    if (end <= i + 3 || end > bytes.length) break;
    if ((type >= 0xe1 && type <= 0xef && type !== 0xee) || type === 0xfe)
      parts.push(bytes.subarray(i, end));
    i = end;
  }
  return parts;
}

// Bun can carry an ICC profile through the intermediate PNG. Include only the source copy.
function withoutRecords(jpeg: Buffer) {
  const chunks: Buffer[] = [];
  let cursor = 0;
  for (const part of records(jpeg)) {
    const start = part.byteOffset - jpeg.byteOffset;
    chunks.push(jpeg.subarray(cursor, start));
    cursor = start + part.length;
  }
  return cursor ? Buffer.concat([...chunks, jpeg.subarray(cursor)]) : jpeg;
}

export async function samePhotoMetadata(jpeg: Buffer, decoded: Buffer) {
  const before = await new Bun.Image(jpeg).metadata();
  const after = await new Bun.Image(decoded).metadata();
  const parts = records(jpeg);
  const clip = motionVideo(jpeg, parts);
  return (
    before.width === after.width &&
    before.height === after.height &&
    (!clip || decoded.subarray(-clip.length).equals(clip)) &&
    parts.every((part) => decoded.includes(part))
  );
}

// EXIF and the multi-picture index use TIFF offsets relative to their own byte-order marks.
// Patch fields in place so private MakerNote offsets and unknown tags stay intact.
function directory(bytes: Buffer) {
  const little = bytes.toString("ascii", 0, 2) === "II";
  const short = (at: number) => (little ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at));
  const long = (at: number) => (little ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at));
  const write = (at: number, value: number, size = 4) =>
    little ? bytes.writeUIntLE(value, at, size) : bytes.writeUIntBE(value, at, size);
  function fields(start: number) {
    const result = new Map<number, number>();
    const end = start && start + 2 <= bytes.length ? start + 2 + short(start) * 12 : 0;
    if (end && end <= bytes.length)
      for (let i = start + 2; i < end; i += 12) result.set(short(i), i);
    return { result, next: end && end + 4 <= bytes.length ? end : 0 };
  }
  const main = fields(bytes.length >= 8 && short(2) === 42 ? long(4) : 0);
  return { short, long, write, fields, ...main };
}

async function updateExif(part: Buffer, { width, height }: Size, edited: Buffer) {
  const tiff = part.subarray(10);
  const { short, long, write, fields, result, next } = directory(tiff);
  const exif = result.get(0x8769);
  const pixelTags = new Map([
    [0x112, 1],
    [0x100, width],
    [0x101, height],
    [0xa002, width],
    [0xa003, height],
  ]);
  for (const [tag, i] of [...result, ...(exif ? fields(long(exif + 8)).result : [])]) {
    const value = pixelTags.get(tag);
    const type = short(i + 2);
    if (value !== undefined && (type === 3 || type === 4) && long(i + 4) === 1)
      write(i + 8, value, type === 3 ? 2 : 4);
  }
  if (!next || !long(next)) return;
  const directoryOffset = long(next);
  const thumb = fields(directoryOffset).result;
  const offset = thumb.get(0x201);
  const size = thumb.get(0x202);
  // A stale embedded thumbnail makes the gallery look as though the edit never happened.
  write(next, 0);
  if (!offset || !size) return;
  const start = long(offset + 8),
    length = long(size + 8);
  if (start + length > tiff.length) return;
  tiff.fill(0, start, start + length);
  const image = new Bun.Image(edited);
  let edge = 160;
  let preview: Buffer;
  do {
    preview = await image
      .resize(edge, edge, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 75 })
      .buffer();
    edge = Math.floor(edge / 2);
  } while (preview.length > length && edge > 8);
  if (preview.length > length) return;
  preview.copy(tiff, start);
  write(size + 8, preview.length);
  write(next, directoryOffset);
  const dimensions = await new Bun.Image(preview).metadata();
  for (const [tag, value] of [
    [0x112, 1],
    [0x100, dimensions.width],
    [0x101, dimensions.height],
  ] as const) {
    const field = thumb.get(tag);
    if (field) write(field + 8, value, short(field + 2) === 3 ? 2 : 4);
  }
}

// Android motion photos store an MP4 at the end, located backwards by its XMP length.
// Its bytes and timestamp are independent of resizing the still or its gain map.
function motionVideo(original: Buffer, parts: Buffer[]) {
  const packet = parts.find(
    (part) => starts(part, XMP) && (part.includes("MotionPhoto") || part.includes("MicroVideo")),
  );
  if (!packet) return;
  const xml = packet.toString("utf8");
  const item = xml.match(/<Container:Item\b[^>]*Item:Semantic=["']MotionPhoto["'][^>]*>/)?.[0];
  if (!item && !/:(?:MotionPhoto|MicroVideo)=["']1["']/.test(xml)) return;
  const length = Number(
    item?.match(/Item:Length=["'](\d+)/)?.[1] ?? xml.match(/:MicroVideoOffset=["'](\d+)/)?.[1],
  );
  if (length >= 12 && length < original.length) {
    const video = original.subarray(-length);
    if (video.toString("ascii", 4, 8) === "ftyp") return video;
  }
  return null;
}

function updateXmp(
  part: Buffer,
  { width, height }: Size,
  video: Buffer | null | undefined,
  gainLength?: number,
) {
  const start = 4 + XMP.length;
  let xml = part.toString("utf8", start);
  for (const [tag, value] of [
    ["tiff:Orientation", 1],
    ["tiff:ImageWidth", width],
    ["tiff:ImageLength", height],
    ["exif:PixelXDimension", width],
    ["exif:PixelYDimension", height],
  ] as const) {
    xml = xml.replace(
      new RegExp(`(${tag}=["']|<${tag}>)\\d+`, "g"),
      (_, label: string) => label + value,
    );
  }
  // The new JPEG, map and video are contiguous.
  if (video !== undefined) xml = xml.replace(/\s+Item:Padding=["']\d+["']/g, "");
  if (video === null)
    xml = xml
      .replace(
        /<rdf:li\b[^>]*>\s*<Container:Item\b[^>]*Item:Semantic=["']MotionPhoto["'][^>]*>\s*<\/rdf:li>/g,
        "",
      )
      .replace(/\s+[\w.-]+:(?:MotionPhoto|MicroVideo)\w*=["'][^"']*["']/g, "");
  if (gainLength !== undefined) {
    if (gainLength)
      xml = xml.replace(/<Container:Item\b[^>]*\bItem:Semantic=["']GainMap["'][^>]*>/g, (item) =>
        item.replace(/(Item:Length=["'])\d+/, "$1" + gainLength),
      );
    else
      xml = xml
        .replace(
          /<rdf:li\b[^>]*>\s*<Container:Item\b[^>]*Item:Semantic=["']GainMap["'][^>]*>\s*<\/rdf:li>/g,
          "",
        )
        .replace(/\s+hdrgm:Version=["'][^"']*["']/g, "");
  }
  const updated = Buffer.concat([part.subarray(0, start), Buffer.from(xml)]);
  if (updated.length > 65537) return part;
  updated.writeUInt16BE(updated.length - 2, 2);
  return updated;
}

// Keep the encoder's JFIF marker first. A gain map starting with a private marker
// can make readers miss both the gain map and the video that follows it.
const headerLength = (jpeg: Buffer) => (jpeg[3] === 0xe0 ? 4 + jpeg.readUInt16BE(4) : 2);
function wrap(jpeg: Buffer, parts: Buffer[], trailers: Buffer[] = []) {
  const at = headerLength(jpeg);
  return Buffer.concat([jpeg.subarray(0, at), ...parts, jpeg.subarray(at), ...trailers]);
}

// A two-image Ultra HDR JPEG indexes the secondary JPEG from the MPF TIFF header.
// Recalculate both the absolute primary length and the relative offset after encoding.
function gainIndex(index: Buffer) {
  const tiff = index.subarray(8);
  const { long, write, result } = directory(tiff);
  const entry = result.get(0xb002);
  if (!entry || long(entry + 4) !== 32) return;
  const at = long(entry + 8);
  if (at + 32 > tiff.length) return;
  return {
    length: long(at + 20),
    offset: long(at + 24),
    update(primary: number, base: number, secondary: number) {
      write(at + 4, primary);
      write(at + 20, secondary);
      write(at + 24, primary - base);
    },
  };
}

async function transformGain(gain: Buffer, adjustments: Adjustments, exif?: Buffer) {
  const { straighten, crop } = adjustments;
  const parts = records(gain).map((part) => Buffer.from(part));
  // The secondary image follows the primary's orientation, even if it has no EXIF of its own.
  const main = exif && directory(exif.subarray(10));
  const tag = main?.result.get(0x112);
  const rotate = main && tag && main.short(tag + 8) > 1;
  if (!straighten && !crop && !rotate) return gain;
  const uprightMap = await upright(rotate && exif ? wrap(withoutRecords(gain), [exif]) : gain);
  const map = correct(uprightMap, { straighten, crop });
  const image = new Bun.Image(map);
  const size = await image.metadata();
  for (const part of parts) if (starts(part, EXIF)) await updateExif(part, size, map);
  return wrap(withoutRecords(await image.jpeg({ quality: 95 }).buffer()), parts);
}

export async function editedJpeg(
  original: Buffer,
  edited: Buffer,
  geometry: Adjustments | undefined,
  notes: string[],
  heic?: Buffer,
) {
  const image = new Bun.Image(edited);
  const size = await image.metadata();
  const jpeg = withoutRecords(await image.jpeg({ quality: 95 }).buffer());
  let parts: Buffer[] = records(original).map((part) => Buffer.from(part));
  let video = motionVideo(original, parts);
  if (!video && heic?.includes("mpvd")) video = null;
  if (video === null)
    notes.push("The motion photo video was unavailable. This copy is a still photo.");
  const index = parts.find((part) => starts(part, MPF));
  const hasGain = parts.some(
    (part) => starts(part, ISO_GAIN) || (starts(part, XMP) && part.includes("GainMap")),
  );
  if (!hasGain && heic && heicGainMap(heic))
    notes.push("The HEIC decoder did not carry over the HDR gain map. This copy is SDR.");
  const mp = index && gainIndex(index);
  let gain: Buffer | undefined;
  if (hasGain && index && mp && geometry) {
    const offset = original.indexOf(index) + 8 + mp.offset;
    const secondary = original.subarray(offset, offset + mp.length);
    if (secondary.length === mp.length && secondary[0] === 255 && secondary[1] === 216) {
      try {
        gain = await transformGain(
          secondary,
          geometry,
          parts.find((part) => starts(part, EXIF)),
        );
      } catch {
        // The base photo is still usable if the map is corrupt or too small for the crop.
      }
    }
  }
  if (!gain) {
    parts = parts.filter((part) => !starts(part, MPF) && !starts(part, ISO_GAIN));
    if (hasGain)
      notes.push(
        "The Ultra HDR gain map could not be aligned with the edited pixels. This copy is SDR.",
      );
  }
  for (const [i, part] of parts.entries()) {
    if (starts(part, EXIF)) await updateExif(part, size, edited);
    if (starts(part, XMP))
      parts[i] = updateXmp(part, size, video, hasGain ? (gain?.length ?? 0) : undefined);
  }
  if (gain && mp && index) {
    // The MPF offsets are relative to its TIFF header.
    let base = headerLength(jpeg) + 8;
    for (const part of parts) {
      if (part === index) break;
      base += part.length;
    }
    mp.update(jpeg.length + parts.reduce((sum, part) => sum + part.length, 0), base, gain.length);
  }
  const trailers: Buffer[] = [];
  if (gain) trailers.push(gain);
  if (video) trailers.push(video);
  return wrap(jpeg, parts, trailers);
}
