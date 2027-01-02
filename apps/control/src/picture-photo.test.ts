import { expect, test } from "bun:test";
import { png } from "./png-fixture.ts";
import { editedJpeg, samePhotoMetadata } from "./picture-photo.ts";
import { correct, upright } from "./picture-pixels.ts";
import { decodesHeic, HEIC_PHOTO, phonePhoto, sharp } from "./photo-fixture.ts";
import { heicToJpeg } from "./heic.ts";

function record(type: number, name: string, value: Buffer) {
  const part = Buffer.concat([Buffer.from([255, type, 0, 0]), Buffer.from(name), value]);
  part.writeUInt16BE(part.length - 2, 2);
  return part;
}

// A two-picture MPF index. Keep this independent of the production TIFF reader.
async function ultraHdr(video?: Buffer) {
  const photo = await new Bun.Image(png(480, 640)).jpeg().buffer();
  const jpeg = await new Bun.Image(png(120, 160)).jpeg().buffer();
  // Some cameras add an application record after JFIF. Motion-photo readers identify
  // a gain map by its first marker and skip the video if that marker is unrecognised.
  const jfif = 4 + jpeg.readUInt16BE(4);
  const map = Buffer.concat([
    jpeg.subarray(0, jfif),
    record(0xec, "Ducky", Buffer.alloc(10)),
    jpeg.subarray(jfif),
  ]);
  const table = Buffer.alloc(82);
  table.write("MM");
  table.writeUInt16BE(42, 2);
  table.writeUInt32BE(8, 4);
  table.writeUInt16BE(3, 8);
  for (const [i, tag, type, count, value] of [
    [10, 0xb000, 7, 4, 0x30313030],
    [22, 0xb001, 4, 1, 2],
    [34, 0xb002, 7, 32, 50],
  ] as const) {
    table.writeUInt16BE(tag, i);
    table.writeUInt16BE(type, i + 2);
    table.writeUInt32BE(count, i + 4);
    table.writeUInt32BE(value, i + 8);
  }
  table.writeUInt32BE(0x20030000, 50);
  const xmp = record(
    0xe1,
    "http://ns.adobe.com/xap/1.0/\0",
    Buffer.from(
      `<x:xmpmeta xmlns:x="adobe:ns:meta/">
        <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
          <rdf:Description xmlns:tiff="http://ns.adobe.com/tiff/1.0/" xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" xmlns:dc="http://purl.org/dc/elements/1.1/"
            xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/"
            tiff:ImageWidth="480" tiff:ImageLength="640" dc:creator="Artist" hdrgm:Version="1.0" ${video ? 'GCamera:MotionPhoto="1" GCamera:MotionPhotoVersion="1"' : ""}>
          <Container:Directory><rdf:Seq>
            <rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="Primary" Item:Mime="image/jpeg"/></rdf:li>
            <rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="GainMap" Item:Mime="image/jpeg" Item:Length="${map.length}"/></rdf:li>
            ${video ? `<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="MotionPhoto" Item:Mime="video/mp4" Item:Length="${video.length}"/></rdf:li>` : ""}
          </rdf:Seq></Container:Directory>
          </rdf:Description>
        </rdf:RDF>
      </x:xmpmeta>`,
    ),
  );
  const iptc = record(
    0xed,
    "Photoshop 3.0\0",
    Buffer.from("8BIM\x04\x04\0\0\0\0\0\x0a\x1c\x02\x19\0\x05Beach\0"),
  );
  // Use the fixture camera's actual colour profile on hosts with Sharp.
  const camera = sharp && (await phonePhoto(32, 64));
  const marker = camera ? camera.indexOf("ICC_PROFILE") : -1;
  const icc =
    camera && marker >= 4
      ? camera.subarray(marker - 4, marker - 2 + camera.readUInt16BE(marker - 2))
      : record(0xe2, "ICC_PROFILE\0", Buffer.from([1, 1, 5, 4, 3, 2, 1]));
  const iso = record(0xe2, "urn:iso:std:iso:ts:21496:-1\0", Buffer.alloc(4));
  const primary = photo.length + 90 + xmp.length + iptc.length + icc.length + iso.length;
  table.writeUInt32BE(primary, 54);
  table.writeUInt32BE(map.length, 70);
  table.writeUInt32BE(primary - 10, 74);
  const index = record(0xe2, "MPF\0", table);
  const original = Buffer.concat([
    photo.subarray(0, 2),
    index,
    xmp,
    iptc,
    icc,
    iso,
    photo.subarray(2),
    map,
    video ?? Buffer.alloc(0),
  ]);
  return { original, map, iptc, icc, iso, xmp };
}

function gain(bytes: Buffer) {
  const start = bytes.indexOf("MPF\0") + 4;
  expect(start).toBeGreaterThan(4);
  const primary = bytes.readUInt32BE(start + 54);
  const length = bytes.readUInt32BE(start + 70);
  expect(start + bytes.readUInt32BE(start + 74)).toBe(primary);
  expect(bytes.length).toBe(primary + length);
  expect(bytes.includes('Item:Length="' + length + '"')).toBe(true);
  return bytes.subarray(primary);
}

test("aligned photo edits retain the secondary JPEG and all its indexes, XMP, IPTC and ICC", async () => {
  const { original, map, iptc, icc, iso, xmp } = await ultraHdr();
  const notes: string[] = [];
  const edited = await editedJpeg(original, await upright(original), {}, notes);
  for (const segment of [iptc, icc, iso, xmp]) expect(edited.includes(segment)).toBe(true);
  expect(edited.indexOf("ICC_PROFILE")).toBe(edited.lastIndexOf("ICC_PROFILE"));
  expect(await samePhotoMetadata(edited, await new Bun.Image(edited).jpeg().buffer())).toBe(false);
  expect(gain(edited).equals(map)).toBe(true);
  expect(notes).toEqual([]);
});

test("crop and straighten the gain map with the photo and update both dimensions and offsets", async () => {
  const { original } = await ultraHdr();
  const geometry = { straighten: 2, crop: { left: 0.1, top: 0.1, width: 0.8, height: 0.7 } };
  const image = correct(await upright(original), geometry);
  const edited = await editedJpeg(original, image, geometry, []);
  const { width, height } = await new Bun.Image(edited).metadata();
  expect(edited.includes('tiff:ImageWidth="' + width + '"')).toBe(true);
  expect(edited.includes('tiff:ImageLength="' + height + '"')).toBe(true);
  expect(gain(edited)[3]).toBe(0xe0);
  const resized = await new Bun.Image(gain(edited)).metadata();
  expect(Math.abs(resized.width - width / 4)).toBeLessThanOrEqual(1);
  expect(Math.abs(resized.height - height / 4)).toBeLessThanOrEqual(1);
});

test("a full redraw reports loss of the old map without losing unrelated metadata", async () => {
  const { original, iptc, icc } = await ultraHdr();
  const notes: string[] = [];
  const edited = await editedJpeg(original, png(640, 480), undefined, notes);
  expect(notes.join(" ")).toContain("Ultra HDR");
  for (const name of ["MPF\0", "GainMap", "hdrgm:Version", "urn:iso:std:iso:ts:21496"])
    expect(edited.includes(name)).toBe(false);
  for (const segment of [iptc, icc, Buffer.from('dc:creator="Artist"')])
    expect(edited.includes(segment)).toBe(true);
});

test.skipIf(!decodesHeic)(
  "HEIC fallback retains the metadata supplied by the system decoder",
  async () => {
    const jpeg = Buffer.from(await heicToJpeg(HEIC_PHOTO));
    const edited = await editedJpeg(jpeg, await upright(jpeg), {}, []);
    expect(await new Bun.Image(edited).metadata()).toMatchObject({
      width: 64,
      height: 96,
      format: "jpeg",
    });
    expect(edited.indexOf("ICC_PROFILE")).toBe(edited.lastIndexOf("ICC_PROFILE"));

    for (const name of ["Exif\0\0", "ICC_PROFILE"])
      expect(edited.includes(name)).toBe(jpeg.includes(name));
  },
);

// Compare every byte, including unknown vendor data. Only the pixel tags and the preview can change.
test("camera, lens, exposure, date, MakerNote and GPS survive together with a refreshed thumbnail", async () => {
  const { original, icc, iptc } = await ultraHdr();
  const raw = Buffer.alloc(512 + 4096);
  raw.write("II");
  raw.writeUInt16LE(42, 2);
  raw.writeUInt32LE(8, 4);
  function field(i: number, tag: number, type: number, count: number, data: number) {
    raw.writeUInt16LE(tag, i);
    raw.writeUInt16LE(type, i + 2);
    raw.writeUInt32LE(count, i + 4);
    raw.writeUInt32LE(data, i + 8);
  }
  raw.writeUInt16LE(4, 8);
  field(10, 0x110, 2, 7, 320);
  field(22, 0x112, 3, 1, 1);
  field(34, 0x8769, 4, 1, 64);
  field(46, 0x8825, 4, 1, 148);
  raw.writeUInt32LE(196, 58);
  raw.writeUInt16LE(6, 64);
  field(66, 0x829a, 5, 1, 332);
  field(78, 0x9003, 2, 20, 344);
  field(90, 0x927c, 7, 16, 372);
  field(102, 0xa002, 4, 1, 480);
  field(114, 0xa003, 4, 1, 640);
  field(126, 0xa434, 2, 10, 394);
  raw.writeUInt16LE(2, 148);
  field(150, 1, 2, 2, 78);
  field(162, 2, 5, 3, 408);
  raw.writeUInt16LE(3, 196);
  field(198, 0x103, 3, 1, 6);
  field(210, 0x201, 4, 1, 512);
  field(222, 0x202, 4, 1, 4096);
  raw.write("Camera", 320);
  raw.writeUInt32LE(1, 332);
  raw.writeUInt32LE(120, 336);
  raw.write("2026:08:25 12:34:56", 344);
  raw.write("test maker bytes", 372);
  raw.write("Wide lens", 394);
  [42, 1, 30, 1, 0, 1].forEach((value, i) => raw.writeUInt32LE(value, 408 + i * 4));
  const previous = await new Bun.Image(png(40, 40)).jpeg().buffer();
  previous.copy(raw, 512);
  const exif = record(0xe1, "Exif\0\0", raw);
  const source = Buffer.concat([original.subarray(0, 2), exif, original.subarray(2)]);
  const cut = { crop: { left: 0.25, top: 0.25, width: 0.5, height: 0.5 } };
  const edited = await editedJpeg(source, correct(await upright(source), cut), cut, []);
  const start = edited.indexOf("Exif\0\0") + 6;
  const thumbLength = edited.readUInt32LE(start + 230);
  const preview = edited.subarray(start + 512, start + 512 + thumbLength);
  expect(await new Bun.Image(preview).metadata()).toMatchObject({ width: 120, height: 160 });
  const expected = Buffer.from(raw);
  expected.writeUInt32LE(240, 110);
  expected.writeUInt32LE(320, 122);
  expected.writeUInt32LE(thumbLength, 230);
  expect(edited.subarray(start, start + 512).equals(expected.subarray(0, 512))).toBe(true);
  expect(edited.includes(icc) && edited.includes(iptc)).toBe(true);
  expect(gain(edited).length).toBeGreaterThan(0);
});

test("an Ultra HDR motion photo keeps its video when the gain map changes or is removed", async () => {
  const video = Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from("ftypmp42"),
    Buffer.alloc(64),
  ]);
  const { original } = await ultraHdr(video);
  const crop = { crop: { left: 0.1, top: 0.1, width: 0.8, height: 0.8 } };
  const adjusted = correct(await upright(original), crop);
  for (const geometry of [crop, undefined]) {
    const edited = await editedJpeg(original, adjusted, geometry, []);
    expect(edited.subarray(-video.length).equals(video)).toBe(true);
    expect(edited.includes('GCamera:MotionPhoto="1"')).toBe(true);
    if (geometry) expect(gain(edited.subarray(0, -video.length)).length).toBeGreaterThan(0);
  }
  const notes: string[] = [];
  const still = await editedJpeg(original.subarray(0, -video.length), adjusted, crop, notes);
  expect(still.includes("MotionPhoto")).toBe(false);
  expect(notes).toHaveLength(1);
  expect(notes[0]).toContain("video");
});
