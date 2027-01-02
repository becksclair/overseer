/** Invented photos, screenshots and downloads, the same for a pretended phone and an emulator. */
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sharp } from "../apps/control/src/photo-fixture.ts";

type Rational = `${number}/1`;
type Picture = { width: number; height: number; svg: string };
export type Invented = {
  /** Below the shared storage of the phone. */
  path: string;
  type: string;
  minutesAgo: number;
  place?: { latitude: number; longitude: number };
  bytes: Uint8Array;
};

async function drawn({ width, height, svg }: Picture, ending: "jpeg" | "png") {
  if (!sharp) throw new Error("Pictures need the sharp that Sky CUA installs");
  const source = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="Inter, DejaVu Sans, sans-serif">${svg}</svg>`;
  return sharp(Buffer.from(source))[ending]().toBuffer();
}

/** A PDF with these lines, or one that is only a picture, as a scanner makes it. */
export function pdf(page: string[] | { jpeg: Uint8Array; width: number; height: number }) {
  const lines = Array.isArray(page);
  const drawing = lines
    ? `BT /F1 16 Tf 40 760 Td 24 TL ${page.map((line) => `(${line}) Tj T*`).join(" ")} ET`
    : "q 595 0 0 842 0 0 cm /Im Do Q";
  const resource = lines ? "/Font<</F1 5 0 R>>" : "/XObject<</Im 5 0 R>>";
  const objects = [
    ["<</Type/Catalog/Pages 2 0 R>>"],
    ["<</Type/Pages/Kids[3 0 R]/Count 1>>"],
    [`<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents 4 0 R/Resources<<${resource}>>>>`],
    [`<</Length ${drawing.length}>>stream\n${drawing}\nendstream`],
    lines
      ? ["<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"]
      : [
          `<</Type/XObject/Subtype/Image/Width ${page.width}/Height ${page.height}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${page.jpeg.length}>>stream\n`,
          page.jpeg,
          "\nendstream",
        ],
  ];
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n")];
  const size = () => parts.reduce((sum, part) => sum + part.length, 0);
  const offsets = objects.map((body, index) => {
    const at = size();
    for (const part of [`${index + 1} 0 obj\n`, ...body, "\nendobj\n"])
      parts.push(typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from(part));
    return `${String(at).padStart(10, "0")} 00000 n \n`;
  });
  const start = size();
  parts.push(
    Buffer.from(
      `xref\n0 6\n0000000000 65535 f \n${offsets.join("")}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${start}\n%%EOF`,
    ),
  );
  return Buffer.concat(parts);
}

/** Degrees as a camera writes them. */
const degrees = (value: number) => {
  const whole = Math.abs(value);
  const [d, m] = [Math.floor(whole), Math.floor((whole % 1) * 60)];
  const seconds = Math.round((whole - d - m / 60) * 3600);
  return [d, m, seconds].map((part): Rational => `${part}/1`).join(" ");
};
/** With the time, as every camera writes it, and the place if that is on. */
async function photo(
  picture: Picture,
  minutesAgo: number,
  place?: { latitude: number; longitude: number },
) {
  const [date, time] = new Date(Date.now() - minutesAgo * 60_000).toISOString().split(/[T.]/u);
  return sharp!(await drawn(picture, "jpeg"))
    .withExif({
      IFD0: { Make: "Invented", Model: "Camera" },
      IFD2: {
        DateTimeOriginal: `${date!.replaceAll("-", ":")} ${time}`,
        OffsetTimeOriginal: "+00:00",
      },
      ...(place && {
        IFD3: {
          GPSLatitudeRef: place.latitude < 0 ? "S" : "N",
          GPSLatitude: degrees(place.latitude),
          GPSLongitudeRef: place.longitude < 0 ? "W" : "E",
          GPSLongitude: degrees(place.longitude),
        },
      }),
    })
    .jpeg()
    .toBuffer();
}

export const HARBOUR = { latitude: 43.3625, longitude: -8.41 };
const DOOR = `<rect width="2400" height="1800" fill="#d9cbb0"/>
  <rect x="800" y="250" width="800" height="1400" fill="#1f7a45" stroke="#ffffff" stroke-width="40"/>
  <circle cx="1500" cy="980" r="38" fill="#d4af37"/>
  <text x="1200" y="640" font-size="260" fill="#ffffff" text-anchor="middle" font-weight="bold">27</text>`;
const BOAT = `<rect width="2400" height="1000" fill="#9fd3f0"/><rect y="1000" width="2400" height="800" fill="#1d5f8a"/>
  <polygon points="700,1000 1700,1000 1500,1250 900,1250" fill="#c62828"/>
  <polygon points="1200,300 1200,960 1650,960" fill="#ffffff"/>
  <text x="1200" y="1180" font-size="130" fill="#ffffff" text-anchor="middle" font-weight="bold">LUA</text>`;
const BOARDING = `<rect width="1080" height="2400" fill="#101820"/>
  <text x="80" y="420" font-size="90" fill="#ffffff">Flight ZX 418</text>
  <text x="80" y="620" font-size="70" fill="#ffffff">Gate B12</text>
  <text x="80" y="760" font-size="70" fill="#ffffff">Gate closes 18:40</text>
  <text x="80" y="900" font-size="70" fill="#ffffff">Seat 14C</text>`;
const LEASE = `<rect width="1190" height="1684" fill="#ffffff"/>
  <text x="120" y="220" font-size="54" fill="#111111">Storage room agreement</text>
  <text x="120" y="360" font-size="40" fill="#111111">Monthly fee: 85 EUR</text>
  <text x="120" y="440" font-size="40" fill="#111111">Unit: 306</text>`;

/** Newest last. The newest photo is the boat, and the newest of all is the ticket. */
export async function inventedFiles(): Promise<Invented[]> {
  const large = { width: 2400, height: 1800 };
  const scan = { width: 1190, height: 1684 };
  return [
    {
      path: "Documents/storage-room.pdf",
      type: "application/pdf",
      minutesAgo: 9_000,
      bytes: pdf({ ...scan, jpeg: await drawn({ ...scan, svg: LEASE }, "jpeg") }),
    },
    {
      path: "DCIM/Camera/PXL_0001.jpg",
      type: "image/jpeg",
      minutesAgo: 4_400,
      bytes: await photo({ ...large, svg: DOOR }, 4_400),
    },
    {
      path: "Pictures/Screenshots/Screenshot_0002.png",
      type: "image/png",
      minutesAgo: 300,
      bytes: await drawn({ width: 1080, height: 2400, svg: BOARDING }, "png"),
    },
    {
      path: "DCIM/Camera/PXL_0003.jpg",
      type: "image/jpeg",
      minutesAgo: 95,
      place: HARBOUR,
      bytes: await photo({ ...large, svg: BOAT }, 95, HARBOUR),
    },
    {
      path: "Download/ticket-harbour-museum.pdf",
      type: "application/pdf",
      minutesAgo: 40,
      bytes: pdf(["Harbour Museum", "Admission for 2", "Saturday 14:30", "Booking HM-5521"]),
    },
  ];
}

/** Writes them below a folder as they lie on the phone, with the times they are to have. */
export async function writeInvented(folder: string, files: readonly Invented[]) {
  for (const { path, minutesAgo, bytes } of files) {
    const target = join(folder, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
    const time = new Date(Date.now() - minutesAgo * 60_000);
    await utimes(target, time, time);
  }
}
