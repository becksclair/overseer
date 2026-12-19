import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, lstatSync } from "node:fs";
import { chmod, lstat, mkdtemp, open, readFile, rm, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { deflateSync, inflateSync } from "node:zlib";
import {
  linuxDesktopAppIdCandidates,
  normalizeDesktopAppId,
  resolveLinuxDesktopAppId,
  stableDesktopWindowId,
} from "@overseer/protocol";
import {
  getElectronDisplayLayout,
  selectLinuxRegionWithOverlay,
  type LinuxDisplayInfo,
  type LinuxDisplayLayout,
  type MacSnapshotRegion,
} from "./linux-region-overlay.ts";

export type { LinuxDisplayInfo, LinuxDisplayLayout };
import {
  evaluateRegionEligibility,
  evaluateSnapshotEligibility,
  evaluateWindowListEligibility,
  matchesBundleOrSubBundle,
  MAX_LISTED_WINDOWS,
  OWN_APP_BUNDLES,
  SYSTEM_CHROME_BUNDLES,
  SYSTEM_CHROME_OWNERS,
  type MacEligibleWindow,
  type MacRegionRect,
  type MacSelectionResult,
  type MacSnapshotCaptureResult,
  type MacSnapshotPolicy,
  type MacSnapshotWindow,
  type MacWindowListResult,
} from "./mac-snapshot.ts";

const execFileAsync = promisify(execFile);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_SOCKET_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_SELECTION_CHARS = 8_000;
const MAX_AX_CHARS = 8_000;
const MAX_PRIMARY_SELECTION_BYTES = 64 * 1024;
const PRIMARY_SELECTION_TIMEOUT_MS = 1_500;

export const PRIMARY_SELECTION_GPU_TERMINALS = new Set([
  "kitty",
  "alacritty",
  "foot",
  "ghostty",
  "wezterm",
  "rio",
  "org.wezfurlong.wezterm",
  "com.mitchellh.ghostty",
  "codeberg.dnkl.foot",
]);

export interface LinuxSkyCuaWindow {
  nativeWindowId: string;
  id: number;
  pid: number;
  bundleId: string;
  /** Every normalized identity candidate (`app_id` and `wm_class`) for fail-closed policy checks. */
  candidateBundleIds: string[];
  rawAppId?: string;
  ownerName: string;
  title: string;
  focused: boolean;
  hidden: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  hasVerifiedBounds: boolean;
}

export interface LinuxSnapshotRuntime {
  env?: NodeJS.ProcessEnv;
  home?: string;
  resolveSocket?: () => string | undefined;
  exchange?: (socketPath: string, request: object, timeoutMs: number) => Promise<unknown>;
  execCommand?: (
    command: string,
    args: string[],
    options: { timeoutMs: number; maxBuffer?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  decodeToPng?: (bytes: Buffer, mimeType: string) => Promise<Buffer>;
  cropPng?: (png: Buffer, rect: MacRegionRect, displays?: LinuxDisplayLayout) => Promise<Buffer>;
  getDisplayLayout?: () => Promise<LinuxDisplayLayout | undefined>;
  readPrivateCopy?: (filePath: string, expectedSha256?: string) => Promise<Buffer>;
  selectRegionRect?: () => Promise<MacRegionRect | null | undefined>;
  readPrimarySelection?: (env: NodeJS.ProcessEnv) => Promise<string | null>;
  now?: () => string;
}

export interface LinuxSelectionOptions {
  excludePid: number;
  preferredPid?: number;
  policy?: MacSnapshotPolicy;
  timeoutMs?: number;
  allowPrimarySelectionFallback?: boolean;
  runtime?: LinuxSnapshotRuntime;
}

function cleanText(raw: string, maxLength: number): string {
  return raw
    .replace(/[\p{Cc}\r\n]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function isPrivateSocket(filePath: string): boolean {
  try {
    const stat = lstatSync(filePath);
    const uid = process.geteuid?.();
    return stat.isSocket() && (uid === undefined || stat.uid === uid) && (stat.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

export function resolveLinuxSkyCuaSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string | undefined {
  const candidates: string[] = [];
  if (env.XDG_RUNTIME_DIR && path.isAbsolute(env.XDG_RUNTIME_DIR)) {
    candidates.push(path.join(env.XDG_RUNTIME_DIR, "sky-cua", "service.sock"));
  }
  candidates.push(path.join(home, ".cache", "sky-cua", "service.sock"));
  return candidates.find(isPrivateSocket);
}

export function exchangeLinuxSkyCua(
  socketPath: string,
  request: object,
  timeoutMs = 5_000,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const finish = (err?: Error, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      for (const chunk of chunks) chunk.fill(0);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error("sky-cua request timed out")), timeoutMs);
    const socket = createConnection(socketPath);
    socket.on("connect", () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("error", () => finish(new Error("sky-cua socket error")));
    socket.on("close", () => finish(new Error("sky-cua socket closed")));
    socket.on("data", (chunk) => {
      if (typeof chunk === "string") {
        finish(new Error("unexpected text chunk"));
        return;
      }
      totalBytes += chunk.length;
      chunks.push(chunk);
      const newline = chunk.indexOf("\n");
      if (
        totalBytes > MAX_SOCKET_RESPONSE_BYTES ||
        (newline >= 0 && newline !== chunk.length - 1)
      ) {
        finish(new Error("sky-cua response too large or malformed"));
        return;
      }
      if (newline < 0) return;
      try {
        finish(undefined, JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        finish(new Error("sky-cua response is not valid JSON"));
      }
    });
  });
}

export function parsePngDimensions(png: Buffer): { width: number; height: number } | undefined {
  if (
    png.length < 24 ||
    !png.subarray(0, 8).equals(PNG_SIGNATURE) ||
    png.subarray(12, 16).toString("ascii") !== "IHDR"
  )
    return undefined;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width < 1 || height < 1 || width > 16_384 || height > 16_384) return undefined;
  return { width, height };
}

async function defaultDecodeToPng(bytes: Buffer, mimeType: string): Promise<Buffer> {
  if (parsePngDimensions(bytes)) return Buffer.from(bytes);
  // Inside Electron main, nativeImage decodes PNG/JPEG/WebP via Chromium Skia with no subprocess.
  try {
    const electron = await import("electron");
    const image = electron.nativeImage.createFromBuffer(bytes);
    if (!image.isEmpty()) {
      const png = image.toPNG();
      if (parsePngDimensions(png)) return png;
    }
  } catch {
    // Not running under Electron (e.g. unit tests) or codec unavailable.
  }
  const bunImageCtor = (
    globalThis as {
      Bun?: { Image?: new (b: Uint8Array) => { png(): { bytes(): Promise<Uint8Array> } } };
    }
  ).Bun?.Image;
  if (bunImageCtor) {
    const png = Buffer.from(await new bunImageCtor(bytes).png().bytes());
    if (parsePngDimensions(png)) return png;
  }
  // Last-resort conversion for JPEG/WebP when running outside Electron and Bun.Image.
  if (mimeType === "image/webp" || mimeType === "image/jpeg") {
    const dir = await mkdtemp(path.join(tmpdir(), "overseer-img-"));
    const inputPath = path.join(dir, mimeType === "image/webp" ? "in.webp" : "in.jpg");
    const outputPath = path.join(dir, "out.png");
    try {
      const handle = await open(
        inputPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      try {
        await handle.writeFile(bytes);
      } finally {
        await handle.close();
      }
      await execFileAsync("ffmpeg", ["-y", "-loglevel", "error", "-i", inputPath, outputPath], {
        timeout: 8_000,
      });
      const png = await readFile(outputPath);
      if (parsePngDimensions(png)) return png;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  throw new Error("Could not decode image to PNG.");
}

const CROP_DIMENSION_TOLERANCE_PX = 2;

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

/**
 * Maps a logical compositor region rect onto a full-desktop physical PNG capture using verified
 * display layout metadata. Fails closed (`null`) on missing/invalid displays, mixed-DPI outputs,
 * unexpected full-desktop image dimensions, or out-of-bounds crop rectangles.
 */
export function mapLogicalRectToPhysicalCrop(input: {
  rect: MacRegionRect;
  imageSize: { width: number; height: number };
  displays: LinuxDisplayLayout;
}): MacSnapshotRegion | null {
  const { rect, imageSize, displays } = input;
  if (
    !rect ||
    ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return null;
  }
  if (
    !imageSize ||
    !Number.isInteger(imageSize.width) ||
    !Number.isInteger(imageSize.height) ||
    imageSize.width < 1 ||
    imageSize.height < 1
  ) {
    return null;
  }
  if (!Array.isArray(displays) || displays.length === 0) {
    return null;
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let uniformScale: number | undefined;

  for (const display of displays) {
    if (
      !display ||
      !display.bounds ||
      ![
        display.bounds.x,
        display.bounds.y,
        display.bounds.width,
        display.bounds.height,
        display.scaleFactor,
      ].every(Number.isFinite) ||
      display.bounds.width <= 0 ||
      display.bounds.height <= 0 ||
      display.scaleFactor <= 0
    ) {
      return null;
    }
    if (uniformScale === undefined) {
      uniformScale = display.scaleFactor;
    } else if (display.scaleFactor !== uniformScale) {
      // Mixed-DPI multi-monitor full-desktop captures have ambiguous compositor scaling; fail closed.
      return null;
    }
    minX = Math.min(minX, display.bounds.x);
    minY = Math.min(minY, display.bounds.y);
    maxX = Math.max(maxX, display.bounds.x + display.bounds.width);
    maxY = Math.max(maxY, display.bounds.y + display.bounds.height);
  }

  if (uniformScale === undefined || maxX <= minX || maxY <= minY) {
    return null;
  }

  const expectedWidth = Math.round((maxX - minX) * uniformScale);
  const expectedHeight = Math.round((maxY - minY) * uniformScale);
  if (
    Math.abs(imageSize.width - expectedWidth) > CROP_DIMENSION_TOLERANCE_PX ||
    Math.abs(imageSize.height - expectedHeight) > CROP_DIMENSION_TOLERANCE_PX
  ) {
    return null;
  }

  if (rect.x < minX || rect.y < minY || rect.x + rect.width > maxX || rect.y + rect.height > maxY) {
    return null;
  }

  const x = normalizeZero(Math.round((rect.x - minX) * uniformScale));
  const y = normalizeZero(Math.round((rect.y - minY) * uniformScale));
  const rawRight = Math.round((rect.x + rect.width - minX) * uniformScale);
  const rawBottom = Math.round((rect.y + rect.height - minY) * uniformScale);
  if (
    x < 0 ||
    y < 0 ||
    rawRight > imageSize.width + CROP_DIMENSION_TOLERANCE_PX ||
    rawBottom > imageSize.height + CROP_DIMENSION_TOLERANCE_PX
  ) {
    return null;
  }
  const width = Math.min(rawRight, imageSize.width) - x;
  const height = Math.min(rawBottom, imageSize.height) - y;
  if (width < 1 || height < 1) {
    return null;
  }

  return { x, y, width, height };
}

const PNG_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function pngCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = PNG_CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(pngCrc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function cropStandardPngInMemory(png: Buffer, rect: MacRegionRect): Buffer | undefined {
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) return undefined;
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let sawIhdr = false;
  let sawIend = false;
  const idatParts: Buffer[] = [];
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > png.length) return undefined;
    const data = png.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      if (length !== 13 || sawIhdr) return undefined;
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      const compression = data[10]!;
      const filter = data[11]!;
      const interlace = data[12]!;
      if (
        bitDepth !== 8 ||
        (colorType !== 2 && colorType !== 6) ||
        compression !== 0 ||
        filter !== 0 ||
        interlace !== 0
      ) {
        return undefined;
      }
      sawIhdr = true;
    } else if (type === "IDAT") {
      idatParts.push(data);
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }
  if (!sawIhdr || !sawIend || idatParts.length === 0) return undefined;
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const expectedRawBytes = height * (1 + stride);
  if (expectedRawBytes <= 0 || expectedRawBytes > 64 * 1024 * 1024) return undefined;

  let inflated: Buffer | undefined;
  let decoded: Buffer | undefined;
  let outRaw: Buffer | undefined;
  try {
    inflated = inflateSync(Buffer.concat(idatParts), { maxOutputLength: expectedRawBytes });
    if (inflated.length !== expectedRawBytes) return undefined;
    decoded = Buffer.alloc(height * stride);
    for (let y = 0; y < height; y += 1) {
      const srcRowStart = y * (1 + stride);
      const filterType = inflated[srcRowStart]!;
      const dstRowStart = y * stride;
      const prevRowStart = (y - 1) * stride;
      for (let x = 0; x < stride; x += 1) {
        const rawByte = inflated[srcRowStart + 1 + x]!;
        const left = x >= bpp ? decoded[dstRowStart + x - bpp]! : 0;
        const up = y > 0 ? decoded[prevRowStart + x]! : 0;
        const upLeft = y > 0 && x >= bpp ? decoded[prevRowStart + x - bpp]! : 0;
        let recon: number;
        if (filterType === 0) recon = rawByte;
        else if (filterType === 1) recon = (rawByte + left) & 0xff;
        else if (filterType === 2) recon = (rawByte + up) & 0xff;
        else if (filterType === 3) recon = (rawByte + ((left + up) >>> 1)) & 0xff;
        else if (filterType === 4) recon = (rawByte + paethPredictor(left, up, upLeft)) & 0xff;
        else return undefined;
        decoded[dstRowStart + x] = recon;
      }
    }

    const cropStride = rect.width * bpp;
    outRaw = Buffer.alloc(rect.height * (1 + cropStride));
    for (let row = 0; row < rect.height; row += 1) {
      const dstStart = row * (1 + cropStride);
      outRaw[dstStart] = 0;
      const srcStart = (rect.y + row) * stride + rect.x * bpp;
      decoded.copy(outRaw, dstStart + 1, srcStart, srcStart + cropStride);
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(rect.width, 0);
    ihdr.writeUInt32BE(rect.height, 4);
    ihdr[8] = 8;
    ihdr[9] = colorType;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    const compressed = deflateSync(outRaw);
    return Buffer.concat([
      PNG_SIGNATURE,
      makePngChunk("IHDR", ihdr),
      makePngChunk("IDAT", compressed),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]);
  } catch {
    return undefined;
  } finally {
    inflated?.fill(0);
    decoded?.fill(0);
    outRaw?.fill(0);
  }
}

export async function defaultCropPng(
  png: Buffer,
  rect: MacRegionRect,
  displays?: LinuxDisplayLayout,
): Promise<Buffer> {
  const imageSize = parsePngDimensions(png);
  if (!imageSize) {
    throw new Error("Invalid PNG header for region crop.");
  }
  if (!displays || displays.length === 0) {
    throw new Error("Display layout is unavailable for full-desktop crop.");
  }
  const physicalRect = mapLogicalRectToPhysicalCrop({ rect, imageSize, displays });
  if (!physicalRect) {
    throw new Error("Could not safely map logical region rect onto full-desktop capture.");
  }

  try {
    const electron = await import("electron");
    const image = electron.nativeImage.createFromBuffer(png);
    if (!image.isEmpty()) {
      const cropped = image.crop(physicalRect).toPNG();
      const croppedDims = parsePngDimensions(cropped);
      if (
        croppedDims &&
        croppedDims.width === physicalRect.width &&
        croppedDims.height === physicalRect.height
      ) {
        return cropped;
      }
      cropped.fill(0);
    }
  } catch {
    // Outside Electron.
  }

  const inMemory = cropStandardPngInMemory(png, physicalRect);
  if (inMemory) {
    const croppedDims = parsePngDimensions(inMemory);
    if (
      croppedDims &&
      croppedDims.width === physicalRect.width &&
      croppedDims.height === physicalRect.height
    ) {
      return inMemory;
    }
    inMemory.fill(0);
  }

  const dir = await mkdtemp(path.join(tmpdir(), "overseer-crop-"));
  const inputPath = path.join(dir, "in.png");
  const outputPath = path.join(dir, "out.png");
  try {
    await chmod(dir, 0o700);
    const handle = await open(
      inputPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    try {
      await handle.writeFile(png);
    } finally {
      await handle.close();
    }
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-i",
        inputPath,
        "-vf",
        `crop=${physicalRect.width}:${physicalRect.height}:${physicalRect.x}:${physicalRect.y}`,
        outputPath,
      ],
      { timeout: 8_000 },
    );
    const cropped = await readFile(outputPath);
    const croppedDims = parsePngDimensions(cropped);
    if (
      !croppedDims ||
      croppedDims.width !== physicalRect.width ||
      croppedDims.height !== physicalRect.height
    ) {
      cropped.fill(0);
      throw new Error("Cropped PNG is invalid.");
    }
    return cropped;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function defaultReadPrivateCopy(
  filePath: string,
  expectedSha256?: string,
  allowedDirs?: readonly string[],
): Promise<Buffer> {
  if (!path.isAbsolute(filePath)) throw new Error("Copy path must be absolute.");
  const parentDir = path.dirname(filePath);
  if (allowedDirs && allowedDirs.length > 0 && !allowedDirs.includes(parentDir)) {
    throw new Error("Capture artifact path is outside the private sky-cua folder.");
  }
  const dirInfo = await lstat(parentDir);
  const uid = process.geteuid?.();
  if (
    !dirInfo.isDirectory() ||
    (uid !== undefined && dirInfo.uid !== uid) ||
    (dirInfo.mode & 0o077) !== 0
  ) {
    throw new Error("Capture artifact folder failed ownership or permission checks.");
  }
  const file = await open(
    filePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    await unlink(filePath).catch(() => undefined);
    if (
      !info.isFile() ||
      (uid !== undefined && info.uid !== uid) ||
      (info.mode & 0o077) !== 0 ||
      info.nlink !== 1 ||
      info.size < 1 ||
      info.size > MAX_IMAGE_BYTES
    ) {
      throw new Error("Capture artifact failed ownership or size checks.");
    }
    const bytes = await file.readFile();
    if (expectedSha256) {
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (digest !== expectedSha256) {
        bytes.fill(0);
        throw new Error("Capture artifact digest mismatch.");
      }
    }
    return bytes;
  } finally {
    await file.close();
  }
}

async function defaultExecCommand(
  command: string,
  args: string[],
  options: { timeoutMs: number; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(command, args, {
    timeout: options.timeoutMs,
    maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
  });
  return { stdout, stderr };
}

async function defaultReadPrimarySelection(
  env: NodeJS.ProcessEnv,
  execCommand?: LinuxSnapshotRuntime["execCommand"],
): Promise<string | null> {
  const isWayland = Boolean(env.WAYLAND_DISPLAY);
  const command = isWayland ? "wl-paste" : "xclip";
  const args = isWayland
    ? ["--primary", "--no-newline", "--type", "text"]
    : ["-o", "-selection", "primary", "-t", "UTF8_STRING"];
  try {
    const { stdout } = execCommand
      ? await execCommand(command, args, {
          timeoutMs: PRIMARY_SELECTION_TIMEOUT_MS,
          maxBuffer: MAX_PRIMARY_SELECTION_BYTES,
        })
      : await execFileAsync(command, args, {
          timeout: PRIMARY_SELECTION_TIMEOUT_MS,
          maxBuffer: MAX_PRIMARY_SELECTION_BYTES,
          env,
        });
    return stdout.trim() ? stdout : null;
  } catch {
    return null;
  }
}

export function isPrimarySelectionGpuTerminal(win: Pick<LinuxSkyCuaWindow, "bundleId">): boolean {
  const normalized = normalizeDesktopAppId(win.bundleId);
  if (!normalized) return false;
  return PRIMARY_SELECTION_GPU_TERMINALS.has(normalized.toLowerCase());
}

function sanitizePrimarySelectionText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/(?![\n\t])\p{Cc}/gu, "")
    .trim()
    .slice(0, MAX_SELECTION_CHARS);
}

export function parseLinuxSkyCuaWindow(raw: unknown): LinuxSkyCuaWindow | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const item = raw as Record<string, unknown>;
  const nativeWindowId = typeof item.window_id === "string" ? item.window_id.trim() : "";
  const id = stableDesktopWindowId(nativeWindowId);
  const pid =
    typeof item.pid === "number" && Number.isInteger(item.pid) && item.pid > 0 ? item.pid : 0;
  if (!nativeWindowId || !id || !pid) return undefined;
  const rawAppId = typeof item.app_id === "string" ? item.app_id : undefined;
  const rawWmClass = typeof item.wm_class === "string" ? item.wm_class : undefined;
  const candidateBundleIds = linuxDesktopAppIdCandidates(rawAppId, rawWmClass, nativeWindowId);
  const bundleId = candidateBundleIds[0];
  if (!bundleId) return undefined;
  const ownerName = cleanText(rawWmClass || rawAppId || bundleId, 160);
  if (!ownerName) return undefined;
  const title = cleanText(typeof item.title === "string" ? item.title : "", 200);
  const rawBounds =
    item.bounds && typeof item.bounds === "object"
      ? (item.bounds as Record<string, unknown>)
      : undefined;
  const hasVerifiedBounds =
    typeof rawBounds?.x === "number" &&
    Number.isFinite(rawBounds.x) &&
    typeof rawBounds?.y === "number" &&
    Number.isFinite(rawBounds.y) &&
    typeof rawBounds?.width === "number" &&
    Number.isFinite(rawBounds.width) &&
    rawBounds.width > 0 &&
    typeof rawBounds?.height === "number" &&
    Number.isFinite(rawBounds.height) &&
    rawBounds.height > 0;
  const bounds = hasVerifiedBounds
    ? {
        x: Math.round(rawBounds!.x as number),
        y: Math.round(rawBounds!.y as number),
        width: Math.max(1, Math.round(rawBounds!.width as number)),
        height: Math.max(1, Math.round(rawBounds!.height as number)),
      }
    : { x: 0, y: 0, width: 0, height: 0 };
  return {
    nativeWindowId,
    id,
    pid,
    bundleId,
    candidateBundleIds,
    ...(rawAppId?.trim() ? { rawAppId: rawAppId.trim() } : {}),
    ownerName,
    title,
    focused: item.focused === true,
    hidden: item.hidden === true,
    bounds,
    hasVerifiedBounds,
  };
}

interface LinuxUnverifiedWindow {
  bounds?: MacRegionRect;
}

function rectsOverlap(a: MacRegionRect, b: MacRegionRect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function rawBoundsOf(raw: unknown): MacRegionRect | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const bounds = (raw as { bounds?: unknown }).bounds;
  if (!bounds || typeof bounds !== "object") return undefined;
  const candidate = bounds as Record<string, unknown>;
  const x = typeof candidate.x === "number" ? candidate.x : NaN;
  const y = typeof candidate.y === "number" ? candidate.y : NaN;
  const width = typeof candidate.width === "number" ? candidate.width : NaN;
  const height = typeof candidate.height === "number" ? candidate.height : NaN;
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return undefined;
  return { x, y, width, height };
}

function isTinyHelperWindow(win: LinuxSkyCuaWindow): boolean {
  return (
    win.bounds.width > 0 && win.bounds.height > 0 && win.bounds.width <= 4 && win.bounds.height <= 4
  );
}

function evaluateLinuxWindowListEligibility(
  win: LinuxSkyCuaWindow,
  options: { excludePid?: number; policy?: MacSnapshotPolicy },
) {
  for (const bundleId of win.candidateBundleIds) {
    const verdict = evaluateWindowListEligibility(
      {
        pid: win.pid,
        id: win.id,
        bundleId,
        ownerName: win.ownerName,
        title: win.title,
      },
      options,
    );
    if (!verdict.allowed) return verdict;
  }
  return { allowed: true as const };
}

function evaluateLinuxSnapshotEligibility(
  win: LinuxSkyCuaWindow,
  options: { allowMessaging: boolean; policy?: MacSnapshotPolicy },
) {
  for (const bundleId of win.candidateBundleIds) {
    const verdict = evaluateSnapshotEligibility({
      bundleId,
      ownerName: win.ownerName,
      title: win.title,
      allowMessaging: options.allowMessaging,
      policy: options.policy,
    });
    if (!verdict.allowed) return verdict;
  }
  return { allowed: true as const };
}

function isOwnOrChromeWindow(
  win: LinuxSkyCuaWindow,
  excludePid?: number,
  policy?: MacSnapshotPolicy,
): boolean {
  if (excludePid !== undefined && win.pid === excludePid) return true;
  if (
    win.candidateBundleIds.some((id) => matchesBundleOrSubBundle(id.toLowerCase(), OWN_APP_BUNDLES))
  ) {
    return true;
  }
  const looksLikeChrome =
    win.candidateBundleIds.some((id) =>
      matchesBundleOrSubBundle(id.toLowerCase(), SYSTEM_CHROME_BUNDLES),
    ) || SYSTEM_CHROME_OWNERS.has(win.ownerName);
  if (!looksLikeChrome) return false;
  // Never let a denied/messaging/browser `wm_class` hide behind a system-chrome `app_id`.
  const restrictionCheck = evaluateLinuxSnapshotEligibility(win, {
    allowMessaging: false,
    policy: {
      deniedBundles: policy?.deniedBundles,
      deniedDomains: policy?.deniedDomains,
    },
  });
  return restrictionCheck.allowed;
}

async function queryLinuxWindows(
  runtime: LinuxSnapshotRuntime,
  timeoutMs: number,
): Promise<
  | { windows: LinuxSkyCuaWindow[]; unverifiedVisible: LinuxUnverifiedWindow[]; socketPath: string }
  | undefined
> {
  const socketPath = (
    runtime.resolveSocket ?? (() => resolveLinuxSkyCuaSocketPath(runtime.env, runtime.home))
  )();
  if (!socketPath) return undefined;
  const response = await (runtime.exchange ?? exchangeLinuxSkyCua)(
    socketPath,
    { type: "list_windows" },
    timeoutMs,
  );
  if (!response || typeof response !== "object") return undefined;
  const record = response as { type?: unknown; windows?: unknown };
  if (record.type !== "list_windows" || !Array.isArray(record.windows)) return undefined;
  const windows: LinuxSkyCuaWindow[] = [];
  const unverifiedVisible: LinuxUnverifiedWindow[] = [];
  for (const item of record.windows) {
    const parsed = parseLinuxSkyCuaWindow(item);
    if (parsed) {
      if (!parsed.hidden && !isTinyHelperWindow(parsed)) windows.push(parsed);
      continue;
    }
    if (item && typeof item === "object" && (item as { hidden?: unknown }).hidden === true)
      continue;
    const bounds = rawBoundsOf(item);
    if (bounds && bounds.width <= 4 && bounds.height <= 4) continue;
    unverifiedVisible.push({ bounds });
  }
  return { windows, unverifiedVisible, socketPath };
}

async function queryFocusedLinuxWindow(
  runtime: LinuxSnapshotRuntime,
  timeoutMs: number,
): Promise<{ window: LinuxSkyCuaWindow; socketPath: string } | undefined> {
  const socketPath = (
    runtime.resolveSocket ?? (() => resolveLinuxSkyCuaSocketPath(runtime.env, runtime.home))
  )();
  if (!socketPath) return undefined;
  const response = await (runtime.exchange ?? exchangeLinuxSkyCua)(
    socketPath,
    { type: "focused_window" },
    timeoutMs,
  );
  if (!response || typeof response !== "object") return undefined;
  const record = response as { type?: unknown; window?: unknown };
  if (record.type !== "focused_window" || !record.window) return undefined;
  const parsed = parseLinuxSkyCuaWindow(record.window);
  return parsed ? { window: parsed, socketPath } : undefined;
}

export async function listEligibleLinuxWindows(options: {
  excludePid?: number;
  policy?: MacSnapshotPolicy;
  timeoutMs?: number;
  runtime?: LinuxSnapshotRuntime;
}): Promise<MacWindowListResult> {
  const runtime = options.runtime ?? {};
  let listed: { windows: LinuxSkyCuaWindow[]; socketPath: string } | undefined;
  try {
    listed = await queryLinuxWindows(runtime, options.timeoutMs ?? 5_000);
  } catch {
    return {
      status: "unavailable",
      reason: "sky_cua_error",
      message: "Could not list eligible Linux windows from sky-cua.",
    };
  }
  if (!listed) {
    return {
      status: "unavailable",
      reason: "sky_cua_unavailable",
      message: "Start sky-cua to list eligible Linux windows.",
    };
  }
  const eligible: MacEligibleWindow[] = [];
  const seen = new Set<string>();
  for (const win of listed.windows) {
    if (eligible.length >= MAX_LISTED_WINDOWS) break;
    const verdict = evaluateLinuxWindowListEligibility(win, {
      excludePid: options.excludePid,
      policy: options.policy,
    });
    if (!verdict.allowed) continue;
    const key = `${win.pid}:${win.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    eligible.push({
      pid: win.pid,
      id: win.id,
      bundleId: win.bundleId,
      ownerName: win.ownerName,
      title: win.title,
    });
  }
  return { status: "ok", windows: eligible };
}

export async function captureLinuxWindowSnapshot(options: {
  excludePid: number;
  preferredPid?: number;
  allowMessaging: boolean;
  policy?: MacSnapshotPolicy;
  timeoutMs?: number;
  runtime?: LinuxSnapshotRuntime;
}): Promise<MacSnapshotCaptureResult> {
  const runtime = options.runtime ?? {};
  const timeoutMs = options.timeoutMs ?? 15_000;
  const now = runtime.now ?? (() => new Date().toISOString());

  let listed: Awaited<ReturnType<typeof queryLinuxWindows>>;
  try {
    listed = await queryLinuxWindows(runtime, Math.min(timeoutMs, 5_000));
  } catch {
    listed = undefined;
  }

  if (!listed) {
    return {
      status: "unavailable",
      reason: "window_unverified",
      message:
        "Window capture requires sky-cua to verify window identity and privacy rules on Linux.",
    };
  }

  const candidates = listed.windows.filter(
    (win) => !isOwnOrChromeWindow(win, options.excludePid, options.policy),
  );
  const target =
    (options.preferredPid !== undefined
      ? candidates.find((win) => win.pid === options.preferredPid)
      : undefined) ??
    candidates.find((win) => win.focused) ??
    candidates[0];

  if (!target) {
    return {
      status: "unavailable",
      reason: "no_window",
      message: "No eligible desktop window is visible to capture.",
    };
  }

  const hasDeniedTitles = Boolean(options.policy?.deniedTitles?.some((entry) => entry.trim()));
  if (hasDeniedTitles && !target.title.trim()) {
    return {
      status: "unavailable",
      reason: "unverified_window_title",
      message: "Could not verify the window title against your denylist; declined fail-closed.",
    };
  }

  const verdict = evaluateLinuxSnapshotEligibility(target, {
    allowMessaging: options.allowMessaging,
    policy: options.policy,
  });
  if (!verdict.allowed) {
    return {
      status: "unavailable",
      reason: verdict.reason,
      message: verdict.message,
    };
  }

  const requestId = `overseer-${randomUUID()}`;
  const allowedAppshotsDirs = [
    path.join(path.dirname(listed.socketPath), "appshots"),
    path.join(tmpdir(), "sky-cua", "appshots"),
  ];
  let png: Buffer | undefined;
  try {
    const response = await (runtime.exchange ?? exchangeLinuxSkyCua)(
      listed.socketPath,
      {
        type: "appshot_capture",
        request_id: requestId,
        target: { window_id: target.nativeWindowId, pid: target.pid },
        flags: { include_ax_text: true },
      },
      timeoutMs,
    );
    const result =
      response && typeof response === "object"
        ? (response as { type?: unknown; result?: Record<string, unknown> }).result
        : undefined;
    const application =
      result?.application && typeof result.application === "object"
        ? (result.application as { pid?: unknown; window_id?: unknown; app_id?: unknown })
        : undefined;
    const image =
      result?.image && typeof result.image === "object"
        ? (result.image as {
            path?: unknown;
            mime_type?: unknown;
            dimensions?: { width?: unknown; height?: unknown };
          })
        : undefined;
    const appshot =
      result?.appshot && typeof result.appshot === "object"
        ? (result.appshot as { image?: { sha256?: unknown } })
        : undefined;
    const appIdMatches =
      application?.app_id === undefined ||
      application?.app_id === null ||
      application?.app_id === "" ||
      (typeof application.app_id === "string" &&
        (application.app_id === target.bundleId ||
          (target.rawAppId !== undefined && application.app_id === target.rawAppId) ||
          target.candidateBundleIds.some(
            (candidate) =>
              candidate.toLowerCase() ===
              (normalizeDesktopAppId(application.app_id as string)?.toLowerCase() ?? ""),
          ) ||
          application.app_id === target.nativeWindowId));
    if (
      (response as { type?: unknown })?.type !== "appshot_capture" ||
      result?.request_id !== requestId ||
      application?.pid !== target.pid ||
      application?.window_id !== target.nativeWindowId ||
      !appIdMatches ||
      typeof image?.path !== "string"
    ) {
      return {
        status: "unavailable",
        reason: "capture_failed",
        message: "Could not capture the active Linux window.",
      };
    }
    const expectedSha =
      typeof appshot?.image?.sha256 === "string" ? appshot.image.sha256 : undefined;
    const rawBytes = runtime.readPrivateCopy
      ? await runtime.readPrivateCopy(image.path, expectedSha)
      : await defaultReadPrivateCopy(image.path, expectedSha, allowedAppshotsDirs);
    try {
      const mimeType = typeof image.mime_type === "string" ? image.mime_type : "image/png";
      png = await (runtime.decodeToPng ?? defaultDecodeToPng)(rawBytes, mimeType);
    } finally {
      if (png !== rawBytes) rawBytes.fill(0);
    }
    const dims = parsePngDimensions(png);
    const imageWidth =
      dims?.width ?? (typeof image.dimensions?.width === "number" ? image.dimensions.width : 0);
    const imageHeight =
      dims?.height ?? (typeof image.dimensions?.height === "number" ? image.dimensions.height : 0);
    if (!imageWidth || !imageHeight) {
      png.fill(0);
      return {
        status: "unavailable",
        reason: "invalid_image",
        message: "Captured window image is invalid.",
      };
    }
    // Post-capture TOCTOU verification: ensure the same window kept its title and eligibility.
    const afterListed = await queryLinuxWindows(runtime, Math.min(timeoutMs, 4_000));
    const after = afterListed?.windows.find(
      (win) =>
        win.nativeWindowId === target.nativeWindowId &&
        win.pid === target.pid &&
        win.bundleId === target.bundleId,
    );
    const afterVerdict = after
      ? evaluateLinuxSnapshotEligibility(after, {
          allowMessaging: options.allowMessaging,
          policy: options.policy,
        })
      : undefined;
    if (
      !after ||
      after.title !== target.title ||
      (hasDeniedTitles && !after.title.trim()) ||
      !afterVerdict?.allowed
    ) {
      png.fill(0);
      return {
        status: "unavailable",
        reason: "window_changed",
        message: "The target window changed during capture; snapshot discarded.",
      };
    }
    const rawAx = typeof result.ax_text === "string" ? result.ax_text.trim() : "";
    const axText = rawAx ? rawAx.slice(0, MAX_AX_CHARS) : undefined;
    const axTruncated = rawAx.length > MAX_AX_CHARS;
    const snapshotWindow: MacSnapshotWindow = {
      id: target.id,
      title: target.title,
      bundleId: target.bundleId,
      ownerName: target.ownerName,
      pid: target.pid,
      bounds: target.bounds,
    };
    return {
      status: "captured",
      window: snapshotWindow,
      imageWidth,
      imageHeight,
      png,
      ...(axText ? { axText, axTruncated } : {}),
      capturedAt: now(),
    };
  } catch {
    png?.fill(0);
    return {
      status: "unavailable",
      reason: "capture_failed",
      message: "Could not capture the active Linux window.",
    };
  }
}

export function parseSlurpGeometry(stdout: string): MacRegionRect | undefined {
  const match = /^\s*(-?\d+),(-?\d+)\s+(\d+)x(\d+)\s*$/u.exec(stdout.trim());
  if (!match) return undefined;
  return {
    x: Number(match[1]),
    y: Number(match[2]),
    width: Number(match[3]),
    height: Number(match[4]),
  };
}

export async function captureLinuxRegionSnapshot(options: {
  bundleRoot?: string;
  excludePid: number;
  rect?: MacRegionRect;
  allowMessaging: boolean;
  policy?: MacSnapshotPolicy;
  timeoutMs?: number;
  runtime?: LinuxSnapshotRuntime;
}): Promise<MacSnapshotCaptureResult> {
  const runtime = options.runtime ?? {};
  const exec = runtime.execCommand ?? defaultExecCommand;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const now = runtime.now ?? (() => new Date().toISOString());

  const hasDeniedTitles = Boolean(options.policy?.deniedTitles?.some((entry) => entry.trim()));

  const checkRegionPolicy = async (rect: MacRegionRect) => {
    let listed: Awaited<ReturnType<typeof queryLinuxWindows>>;
    try {
      listed = await queryLinuxWindows(runtime, 4_000);
    } catch {
      listed = undefined;
    }
    if (!listed) {
      return {
        allowed: false as const,
        reason: "window_unverified",
        message:
          "Region capture requires sky-cua to verify overlapping windows against privacy rules on Linux.",
      };
    }
    for (const unverified of listed.unverifiedVisible) {
      if (!unverified.bounds || rectsOverlap(rect, unverified.bounds)) {
        return {
          allowed: false as const,
          reason: "window_unverified",
          message:
            "An overlapping window is missing verified identity; region capture declined fail-closed.",
        };
      }
    }
    for (const win of listed.windows) {
      if (isOwnOrChromeWindow(win, options.excludePid, options.policy)) continue;
      // Treat windows with missing/non-positive compositor bounds as potentially overlapping `rect`.
      const overlaps = !win.hasVerifiedBounds || rectsOverlap(rect, win.bounds);
      if (!overlaps) continue;
      if (hasDeniedTitles && !win.title.trim()) {
        return {
          allowed: false as const,
          reason: "unverified_window_title",
          message:
            "Could not verify overlapping window title against your denylist; declined fail-closed.",
        };
      }
      const verdict = evaluateLinuxSnapshotEligibility(win, {
        allowMessaging: options.allowMessaging,
        policy: options.policy,
      });
      if (!verdict.allowed) return verdict;
    }
    return evaluateRegionEligibility(
      rect,
      listed.windows.map((win) => ({
        pid: win.pid,
        bundleId: win.bundleId,
        ownerName: win.ownerName,
        title: win.title,
        bounds: win.hasVerifiedBounds ? win.bounds : rect,
      })),
      {
        excludePid: options.excludePid,
        allowMessaging: options.allowMessaging,
        policy: options.policy,
      },
    );
  };

  /**
   * Interactive region selectors that do not report the chosen rect (`spectacle -r`,
   * `gnome-screenshot -a`) must fail closed if any visible non-own/non-chrome window is ineligible.
   */
  const checkAllVisibleWindowsEligible = async () => {
    let listed: Awaited<ReturnType<typeof queryLinuxWindows>>;
    try {
      listed = await queryLinuxWindows(runtime, 4_000);
    } catch {
      listed = undefined;
    }
    if (!listed) {
      return {
        allowed: false as const,
        reason: "window_unverified",
        message:
          "Interactive region capture requires sky-cua to verify visible windows against privacy rules on Linux.",
      };
    }
    if (listed.unverifiedVisible.length > 0) {
      return {
        allowed: false as const,
        reason: "window_unverified",
        message:
          "A visible window is missing verified identity; region capture declined fail-closed.",
      };
    }
    for (const win of listed.windows) {
      if (isOwnOrChromeWindow(win, options.excludePid, options.policy)) continue;
      if (hasDeniedTitles && !win.title.trim()) {
        return {
          allowed: false as const,
          reason: "unverified_window_title",
          message:
            "Could not verify a visible window title against your denylist; declined fail-closed.",
        };
      }
      const verdict = evaluateLinuxSnapshotEligibility(win, {
        allowMessaging: options.allowMessaging,
        policy: options.policy,
      });
      if (!verdict.allowed) return verdict;
    }
    return { allowed: true as const };
  };

  if (options.rect) {
    const verdict = await checkRegionPolicy(options.rect);
    if (!verdict.allowed) {
      return {
        status: "unavailable",
        reason: verdict.reason,
        message: verdict.message,
      };
    }
  }

  const tempDir = await mkdtemp(path.join(tmpdir(), "overseer-region-"));
  const outputPath = path.join(tempDir, "region.png");
  let png: Buffer | undefined;
  try {
    await chmod(tempDir, 0o700);
    let capturedRect = options.rect;
    let usedOpaqueRegionSelector = false;

    type ExplicitCaptureResult =
      | { status: "captured"; png: Buffer }
      | { status: "helper_missing" }
      | { status: "capture_failed" };

    const cleanupPartialOutput = async () => {
      await rm(outputPath, { force: true }).catch(() => undefined);
    };

    const resolveDisplayLayout = async (): Promise<LinuxDisplayLayout | undefined> => {
      try {
        return await (runtime.getDisplayLayout ?? getElectronDisplayLayout)();
      } catch {
        return undefined;
      }
    };

    const captureExplicitRect = async (rect: MacRegionRect): Promise<ExplicitCaptureResult> => {
      let foundAnyTool = false;
      const geometry = `${Math.round(rect.x)},${Math.round(rect.y)} ${Math.round(rect.width)}x${Math.round(rect.height)}`;

      // `grim -g` accepts Wayland logical compositor coordinates directly (including negative
      // offsets) and handles per-output HiDPI natively, so no manual full-desktop crop is needed.
      try {
        await exec("grim", ["-g", geometry, outputPath], { timeoutMs });
        foundAnyTool = true;
        if (existsSync(outputPath)) {
          const captured = await readFile(outputPath);
          await cleanupPartialOutput();
          return { status: "captured", png: captured };
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "ENOENT") foundAnyTool = true;
      }
      await cleanupPartialOutput();

      const captureFullDesktopAndCrop = async (
        command: string,
        args: string[],
      ): Promise<ExplicitCaptureResult | undefined> => {
        try {
          await exec(command, args, { timeoutMs });
          foundAnyTool = true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code !== "ENOENT") foundAnyTool = true;
          await cleanupPartialOutput();
          return undefined;
        }
        if (!existsSync(outputPath)) return undefined;
        const full = await readFile(outputPath);
        await cleanupPartialOutput();
        let cropped: Buffer | undefined;
        try {
          const displays = await resolveDisplayLayout();
          if (runtime.cropPng) {
            const imageSize = parsePngDimensions(full);
            const physicalRect =
              imageSize && displays
                ? mapLogicalRectToPhysicalCrop({ rect, imageSize, displays })
                : null;
            if (!physicalRect) return { status: "capture_failed" };
            cropped = await runtime.cropPng(full, physicalRect, displays);
          } else {
            cropped = await defaultCropPng(full, rect, displays);
          }
          return { status: "captured", png: cropped };
        } catch {
          return { status: "capture_failed" };
        } finally {
          if (cropped !== full) full.fill(0);
        }
      };

      const spectacleResult = await captureFullDesktopAndCrop("spectacle", [
        "-b",
        "-n",
        "-f",
        "-o",
        outputPath,
      ]);
      if (spectacleResult) return spectacleResult;

      const gnomeResult = await captureFullDesktopAndCrop("gnome-screenshot", ["-f", outputPath]);
      if (gnomeResult) return gnomeResult;

      return foundAnyTool ? { status: "capture_failed" } : { status: "helper_missing" };
    };

    const explicitFailureResponse = (
      result: Exclude<ExplicitCaptureResult, { status: "captured" }>,
    ): MacSnapshotCaptureResult =>
      result.status === "helper_missing"
        ? {
            status: "unavailable",
            reason: "helper_missing",
            message: "Region capture requires grim, Spectacle, or gnome-screenshot on Linux.",
          }
        : {
            status: "unavailable",
            reason: "capture_failed",
            message: "Could not capture the selected screen region.",
          };

    if (options.rect) {
      const explicit = await captureExplicitRect(options.rect);
      if (explicit.status !== "captured") {
        return explicitFailureResponse(explicit);
      }
      png = explicit.png;
    } else {
      // First try the in-app transparent Electron overlay so we know the exact rect before capture
      // and only enforce policy against windows intersecting that rect.
      const selectRegionRect =
        runtime.selectRegionRect ??
        (() =>
          selectLinuxRegionWithOverlay({
            bundleRoot: options.bundleRoot,
            timeoutMs,
          }));
      let overlaySelection: MacRegionRect | null | undefined;
      try {
        overlaySelection = await selectRegionRect();
      } catch {
        overlaySelection = undefined;
      }

      if (overlaySelection === null) {
        return {
          status: "unavailable",
          reason: "cancelled",
          message: "Region capture was cancelled.",
        };
      }

      if (overlaySelection !== undefined) {
        const verdict = await checkRegionPolicy(overlaySelection);
        if (!verdict.allowed) {
          return {
            status: "unavailable",
            reason: verdict.reason,
            message: verdict.message,
          };
        }
        capturedRect = overlaySelection;
        usedOpaqueRegionSelector = false;
        const explicit = await captureExplicitRect(overlaySelection);
        if (explicit.status !== "captured") {
          return explicitFailureResponse(explicit);
        }
        png = explicit.png;
      } else {
        // Overlay selector unavailable (headless or non-Electron): fall back to external selectors.
        // Geometry-less selectors fail closed if any visible window is denied.
        const env = runtime.env ?? process.env;
        const isKde = (env.XDG_CURRENT_DESKTOP ?? "").toUpperCase().includes("KDE");
        let attempted = false;
        let cancelled = false;

        const runOpaqueRegionTool = async (command: string, args: string[]) => {
          const preVerdict = await checkAllVisibleWindowsEligible();
          if (!preVerdict.allowed) {
            return { blocked: preVerdict } as const;
          }
          let ran = false;
          try {
            await exec(command, args, { timeoutMs });
            ran = true;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            if (code !== "ENOENT") {
              attempted = true;
              usedOpaqueRegionSelector = true;
              cancelled = true;
            }
          }
          if (ran) {
            attempted = true;
            usedOpaqueRegionSelector = true;
            if (existsSync(outputPath)) png = await readFile(outputPath);
            else cancelled = true;
          }
          return { blocked: undefined } as const;
        };

        if (isKde) {
          const { blocked } = await runOpaqueRegionTool("spectacle", [
            "-b",
            "-n",
            "-r",
            "-o",
            outputPath,
          ]);
          if (blocked) {
            return {
              status: "unavailable",
              reason: blocked.reason,
              message: blocked.message,
            };
          }
        }

        if (!png && !cancelled) {
          try {
            const { stdout } = await exec("slurp", [], { timeoutMs });
            attempted = true;
            const rect = parseSlurpGeometry(stdout);
            if (!rect) {
              cancelled = true;
            } else {
              const verdict = await checkRegionPolicy(rect);
              if (!verdict.allowed) {
                return {
                  status: "unavailable",
                  reason: verdict.reason,
                  message: verdict.message,
                };
              }
              capturedRect = rect;
              usedOpaqueRegionSelector = false;
              const geometry = `${rect.x},${rect.y} ${rect.width}x${rect.height}`;
              await exec("grim", ["-g", geometry, outputPath], { timeoutMs });
              if (existsSync(outputPath)) png = await readFile(outputPath);
            }
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            if (code !== "ENOENT") {
              attempted = true;
              cancelled = true;
            }
          }
        }

        if (!png && !cancelled && !isKde) {
          const { blocked } = await runOpaqueRegionTool("spectacle", [
            "-b",
            "-n",
            "-r",
            "-o",
            outputPath,
          ]);
          if (blocked) {
            return {
              status: "unavailable",
              reason: blocked.reason,
              message: blocked.message,
            };
          }
        }

        if (!png && !cancelled) {
          const { blocked } = await runOpaqueRegionTool("gnome-screenshot", [
            "-a",
            "-f",
            outputPath,
          ]);
          if (blocked) {
            return {
              status: "unavailable",
              reason: blocked.reason,
              message: blocked.message,
            };
          }
        }

        if (!png) {
          return cancelled
            ? {
                status: "unavailable",
                reason: "cancelled",
                message: "Region capture was cancelled.",
              }
            : {
                status: "unavailable",
                reason: attempted ? "capture_failed" : "helper_missing",
                message: attempted
                  ? "Could not capture the selected screen region."
                  : "Region capture requires Spectacle, slurp+grim, or gnome-screenshot on Linux.",
              };
        }
      }
    }

    const postVerdict =
      capturedRect && !usedOpaqueRegionSelector
        ? await checkRegionPolicy(capturedRect)
        : await checkAllVisibleWindowsEligible();
    if (!postVerdict.allowed) {
      png.fill(0);
      return {
        status: "unavailable",
        reason: postVerdict.reason,
        message: postVerdict.message,
      };
    }

    const dims = parsePngDimensions(png);
    if (!dims) {
      png.fill(0);
      return {
        status: "unavailable",
        reason: "invalid_image",
        message: "Captured region image is invalid.",
      };
    }

    return {
      status: "captured",
      window: {
        id: 1,
        title: "Selected region",
        ownerName: "Screen Region",
        pid: 0,
        bounds: capturedRect ?? { x: 0, y: 0, width: dims.width, height: dims.height },
      },
      imageWidth: dims.width,
      imageHeight: dims.height,
      png,
      capturedAt: now(),
    };
  } catch {
    png?.fill(0);
    return {
      status: "unavailable",
      reason: "capture_failed",
      message: "Could not capture the selected screen region.",
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

interface LinuxAtspiText {
  content?: unknown;
  content_suppressed?: unknown;
  truncated?: unknown;
  selections?: unknown;
}

interface LinuxAtspiElement {
  role?: unknown;
  state_flags?: unknown;
  text?: unknown;
}

function isProtectedAtspiElement(element: LinuxAtspiElement, text?: LinuxAtspiText): boolean {
  if (text?.content_suppressed === true) return true;
  const role = typeof element.role === "string" ? element.role.toLowerCase() : "";
  if (role.includes("password") || role.includes("secret")) return true;
  const flags = Array.isArray(element.state_flags)
    ? element.state_flags.filter((f): f is string => typeof f === "string")
    : [];
  return flags.some((flag) => {
    const lower = flag.toLowerCase();
    return lower === "password" || lower === "protected" || lower === "secret";
  });
}

function extractSelectionFromAtspiElements(
  elements: unknown[],
): { status: "ok"; text: string } | { status: "protected" } | { status: "empty" } {
  const focusedElements: LinuxAtspiElement[] = [];
  for (const raw of elements) {
    if (!raw || typeof raw !== "object") continue;
    const element = raw as LinuxAtspiElement;
    const flags = Array.isArray(element.state_flags)
      ? element.state_flags.filter((f): f is string => typeof f === "string")
      : [];
    if (flags.some((flag) => flag.toLowerCase() === "focused")) {
      focusedElements.push(element);
    }
  }
  // Fail closed if any focused element is a protected/password field.
  for (const element of focusedElements) {
    const text =
      element.text && typeof element.text === "object"
        ? (element.text as LinuxAtspiText)
        : undefined;
    if (isProtectedAtspiElement(element, text)) return { status: "protected" };
  }
  // Only read selections from focused elements so unfocused sibling windows of the same process
  // cannot leak highlighted text across window-title policies.
  for (const element of focusedElements) {
    const text =
      element.text && typeof element.text === "object"
        ? (element.text as LinuxAtspiText)
        : undefined;
    if (!text) continue;
    if (typeof text.content !== "string" || !Array.isArray(text.selections)) continue;
    const chars = Array.from(text.content);
    const pieces: string[] = [];
    for (const rawSel of text.selections) {
      if (!rawSel || typeof rawSel !== "object") continue;
      const { start_offset: start, end_offset: end } = rawSel as {
        start_offset?: unknown;
        end_offset?: unknown;
      };
      if (
        typeof start !== "number" ||
        typeof end !== "number" ||
        !Number.isInteger(start) ||
        !Number.isInteger(end)
      ) {
        continue;
      }
      const from = Math.min(start, end);
      const to = Math.max(start, end);
      if (from < 0 || to <= from || to > chars.length) continue;
      const snippet = chars.slice(from, to).join("").trim();
      if (snippet) pieces.push(snippet);
    }
    const combined = pieces.join("\n").trim().slice(0, MAX_SELECTION_CHARS);
    if (combined) return { status: "ok", text: combined };
  }
  return { status: "empty" };
}

export async function readLinuxSelectedText(
  options: LinuxSelectionOptions,
): Promise<MacSelectionResult> {
  const runtime = options.runtime ?? {};
  const env = runtime.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 6_000;
  const allowPrimarySelectionFallback =
    options.allowPrimarySelectionFallback ?? env.OVERSEER_LINUX_PRIMARY_SELECTION_FALLBACK === "1";

  let beforeQuery: { window: LinuxSkyCuaWindow; socketPath: string } | undefined;
  try {
    beforeQuery = await queryFocusedLinuxWindow(runtime, Math.min(timeoutMs, 3_000));
  } catch {
    beforeQuery = undefined;
  }

  if (!beforeQuery) {
    return {
      status: "unavailable",
      reason: "window_unverified",
      message: "Reading highlighted text on Linux requires sky-cua to verify the active window.",
    };
  }
  const { window: before, socketPath } = beforeQuery;

  if (isOwnOrChromeWindow(before, options.excludePid, options.policy)) {
    return {
      status: "unavailable",
      reason: "no_selection",
      message: "No eligible foreground window is focused.",
    };
  }

  if (options.policy?.deniedTitles?.some((entry) => entry.trim()) && !before.title.trim()) {
    return {
      status: "unavailable",
      reason: "unverified_window_title",
      message:
        "Could not verify the foreground window title against your denylist; declined fail-closed.",
    };
  }

  const preVerdict = evaluateLinuxSnapshotEligibility(before, {
    allowMessaging: false,
    policy: options.policy,
  });
  if (!preVerdict.allowed) {
    return {
      status: "unavailable",
      reason: preVerdict.reason,
      message: preVerdict.message,
    };
  }

  // Read window-bound AT-SPI text selection through sky-cua (`capture_screen: "never"`).
  // PRIMARY selection is off by default and only read when explicitly opted in for allowlisted GPU
  // terminals after AT-SPI returns empty and window identity + policy are verified before & after.
  let stateResponse: unknown;
  try {
    stateResponse = await (runtime.exchange ?? exchangeLinuxSkyCua)(
      socketPath,
      { type: "get_app_state", capture_screen: "never" },
      Math.min(timeoutMs, 3_000),
    );
  } catch {
    return {
      status: "unavailable",
      reason: "selection_unavailable",
      message: "Could not read highlighted text from the focused window.",
    };
  }

  const snapshot =
    stateResponse &&
    typeof stateResponse === "object" &&
    (stateResponse as { type?: unknown }).type === "get_app_state" &&
    (stateResponse as { snapshot?: unknown }).snapshot &&
    typeof (stateResponse as { snapshot?: unknown }).snapshot === "object"
      ? ((stateResponse as { snapshot: Record<string, unknown> }).snapshot as {
          focused_app?: {
            pid?: unknown;
            app_id?: unknown;
            name?: unknown;
            window_handle?: unknown;
            window_title?: unknown;
          };
          elements?: unknown;
        })
      : undefined;
  const focusedApp = snapshot?.focused_app;
  if (!snapshot || !focusedApp || !Array.isArray(snapshot.elements)) {
    return {
      status: "unavailable",
      reason: "selection_unavailable",
      message: "Could not read highlighted text from the focused window.",
    };
  }
  // Require an exact compositor window handle match so get_app_state is bound to the checked window.
  const handleMatches =
    typeof focusedApp.window_handle === "string" &&
    focusedApp.window_handle === before.nativeWindowId;
  const titleMatches =
    focusedApp.window_title === undefined ||
    focusedApp.window_title === null ||
    (typeof focusedApp.window_title === "string" &&
      cleanText(focusedApp.window_title, 200) === before.title);
  const resolvedAppId = resolveLinuxDesktopAppId(
    typeof focusedApp.app_id === "string" ? focusedApp.app_id : undefined,
    typeof focusedApp.name === "string" ? focusedApp.name : undefined,
    typeof focusedApp.window_handle === "string" ? focusedApp.window_handle : before.nativeWindowId,
  );
  const appMatches =
    resolvedAppId === before.bundleId ||
    focusedApp.app_id === before.bundleId ||
    (before.rawAppId !== undefined && focusedApp.app_id === before.rawAppId) ||
    (typeof focusedApp.app_id === "string" &&
      before.candidateBundleIds.some(
        (candidate) =>
          candidate.toLowerCase() ===
          (normalizeDesktopAppId(focusedApp.app_id as string)?.toLowerCase() ?? ""),
      )) ||
    focusedApp.app_id === before.nativeWindowId;
  if (focusedApp.pid !== before.pid || !handleMatches || !titleMatches || !appMatches) {
    return {
      status: "unavailable",
      reason: "window_changed_during_capture",
      message: "The focused window changed while reading selection; discarded fail-closed.",
    };
  }

  const extracted = extractSelectionFromAtspiElements(snapshot.elements);
  if (extracted.status === "protected") {
    return {
      status: "unavailable",
      reason: "protected_field",
      message: "Protected text fields cannot be read.",
    };
  }

  let selectedText: string | undefined;
  if (extracted.status === "ok") {
    selectedText = extracted.text;
  } else if (allowPrimarySelectionFallback && isPrimarySelectionGpuTerminal(before)) {
    // Explicit opt-in fallback for GPU terminals that do not expose AT-SPI selection ranges.
    const readPrimary =
      runtime.readPrimarySelection ??
      ((procEnv: NodeJS.ProcessEnv) => defaultReadPrimarySelection(procEnv, runtime.execCommand));
    let rawPrimary: string | null = null;
    try {
      rawPrimary = await readPrimary(env);
    } catch {
      rawPrimary = null;
    }
    if (typeof rawPrimary === "string") {
      const sanitized = sanitizePrimarySelectionText(rawPrimary);
      if (sanitized) selectedText = sanitized;
    }
  }

  if (!selectedText) {
    return {
      status: "unavailable",
      reason: "no_selection",
      message: "Nothing is highlighted in the active window.",
    };
  }

  // Re-verify focused window after reading selection so a window switch cannot leak text.
  let afterQuery: { window: LinuxSkyCuaWindow; socketPath: string } | undefined;
  try {
    afterQuery = await queryFocusedLinuxWindow(runtime, Math.min(timeoutMs, 2_000));
  } catch {
    afterQuery = undefined;
  }
  const after = afterQuery?.window;
  const afterVerdict = after
    ? evaluateLinuxSnapshotEligibility(after, {
        allowMessaging: false,
        policy: options.policy,
      })
    : undefined;
  if (
    !after ||
    after.pid !== before.pid ||
    after.nativeWindowId !== before.nativeWindowId ||
    after.bundleId !== before.bundleId ||
    after.title !== before.title ||
    !afterVerdict?.allowed
  ) {
    return {
      status: "unavailable",
      reason: "window_changed_during_capture",
      message: "The focused window changed while reading selection; discarded fail-closed.",
    };
  }

  return {
    status: "selected_text",
    text: selectedText,
    appName: before.ownerName,
    windowTitle: before.title,
  };
}
