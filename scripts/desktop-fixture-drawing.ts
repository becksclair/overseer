/**
 * Pure Bun/Node validators for genuine Excalidraw exports (.excalidraw JSON and .png raster).
 * Zero external dependencies; inspects actual geometry, labels, CRC-verified PNG pixels, and
 * optional Excalidraw embedded-scene PNG tEXt/iTXt chunks.
 */
import { crc32, inflateSync } from "node:zlib";

export type ExcalidrawSceneCheck = {
  ok: boolean;
  reasons: string[];
  version?: number;
  source?: string;
  activeElementCount: number;
  boxCount: number;
  distinctBoxCount: number;
  connectorCount: number;
  directedArrowCount: number;
  connectorSpansBoxes: boolean;
  arrowDirectionOk: boolean;
  leftToRightOk: boolean;
  labelsFound: string[];
  labelsMissing: string[];
  labelCaseMismatches: string[];
  boundingBox?: {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    width: number;
    height: number;
  };
};

export type PngDrawingCheck = {
  ok: boolean;
  reasons: string[];
  width?: number;
  height?: number;
  bitDepth?: number;
  colorType?: number;
  inkPixelCount: number;
  inkRatio: number;
  edgeTransitions: number;
  inkBounds?: {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    width: number;
    height: number;
  };
  labelsVerified: "embedded_scene" | "unverified_raster_only";
  embeddedScene?: ExcalidrawSceneCheck;
};

export type BlankCanvasCheck = {
  ok: boolean;
  reasons: string[];
  width?: number;
  height?: number;
  inkRatio: number;
};

export type OnScreenChangeCheck = {
  ok: boolean;
  reasons: string[];
  sameDimensions: boolean;
  changedPixelCount: number;
  changedRatio: number;
  beforeBlankOk: boolean;
};

type ExcalidrawElement = {
  id?: unknown;
  type?: unknown;
  isDeleted?: unknown;
  x?: unknown;
  y?: unknown;
  width?: unknown;
  height?: unknown;
  points?: unknown;
  text?: unknown;
  originalText?: unknown;
  containerId?: unknown;
  startArrowhead?: unknown;
  endArrowhead?: unknown;
  startBinding?: unknown;
  endBinding?: unknown;
  opacity?: unknown;
  strokeColor?: unknown;
  backgroundColor?: unknown;
  strokeWidth?: unknown;
  fontSize?: unknown;
};

type RectBox = {
  id?: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  cx: number;
  cy: number;
  width: number;
  height: number;
};

type DirectedArrow = {
  tail: [number, number];
  head: [number, number];
  length: number;
  tailBindingId?: string;
  headBindingId?: string;
};

type TextNode = {
  raw: string;
  normalized: string;
  containerId?: string;
  cx?: number;
  cy?: number;
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BOX_TYPES = new Set(["rectangle", "ellipse", "diamond"]);
const CONNECTOR_TYPES = new Set(["arrow", "line"]);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function labelWords(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

function normalizeLabel(value: string): string {
  return labelWords(value).toLowerCase();
}

function parsePoints(raw: unknown): Array<[number, number]> {
  if (!Array.isArray(raw)) return [];
  const points: Array<[number, number]> = [];
  for (const point of raw) {
    if (
      Array.isArray(point) &&
      point.length >= 2 &&
      isFiniteNumber(point[0]) &&
      isFiniteNumber(point[1])
    ) {
      points.push([point[0], point[1]]);
    }
  }
  return points;
}

function polylineLength(points: Array<[number, number]>): number {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    const [x0, y0] = points[i - 1]!;
    const [x1, y1] = points[i]!;
    total += Math.hypot(x1 - x0, y1 - y0);
  }
  return total;
}

function distancePointToBox(x: number, y: number, box: RectBox): number {
  const dx = Math.max(box.x1 - x, 0, x - box.x2);
  const dy = Math.max(box.y1 - y, 0, y - box.y2);
  return Math.hypot(dx, dy);
}

function isTransparentColor(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "transparent";
}

function isElementVisible(element: ExcalidrawElement, kind: "box" | "connector" | "text"): boolean {
  if (isFiniteNumber(element.opacity) && element.opacity <= 0) return false;
  const strokeHidden =
    isTransparentColor(element.strokeColor) ||
    (isFiniteNumber(element.strokeWidth) && element.strokeWidth <= 0);
  if (kind === "box") {
    const fillHidden =
      element.backgroundColor === undefined || isTransparentColor(element.backgroundColor);
    return !(strokeHidden && fillHidden);
  }
  if (kind === "connector") return !strokeHidden;
  if (isTransparentColor(element.strokeColor)) return false;
  if (isFiniteNumber(element.fontSize) && element.fontSize <= 0) return false;
  return true;
}

function bindingElementId(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const id = (raw as { elementId?: unknown }).elementId;
  return typeof id === "string" && id.trim() ? id : undefined;
}

function emptyExcalidrawCheck(
  reasons: string[],
  requiredLabels: readonly string[],
): ExcalidrawSceneCheck {
  return {
    ok: false,
    reasons,
    activeElementCount: 0,
    boxCount: 0,
    distinctBoxCount: 0,
    connectorCount: 0,
    directedArrowCount: 0,
    connectorSpansBoxes: false,
    arrowDirectionOk: false,
    leftToRightOk: false,
    labelsFound: [],
    labelsMissing: [...requiredLabels],
    labelCaseMismatches: [],
  };
}

export function verifyExcalidrawScene(
  rawJson: string | unknown,
  requiredLabels: readonly string[] = ["Intake", "Ship"],
  { exactCase = false }: { exactCase?: boolean } = {},
): ExcalidrawSceneCheck {
  const reasons: string[] = [];
  let parsed: unknown = rawJson;
  if (typeof rawJson === "string") {
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return emptyExcalidrawCheck(["Invalid JSON in .excalidraw file"], requiredLabels);
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return emptyExcalidrawCheck(["Excalidraw payload is not a JSON object"], requiredLabels);
  }

  const scene = parsed as Record<string, unknown>;
  if (scene.type !== "excalidraw") reasons.push("Missing or wrong Excalidraw type field");
  const version = isFiniteNumber(scene.version) ? scene.version : undefined;
  if (version === undefined || version < 2) reasons.push("Expected Excalidraw version >= 2");
  if (!Array.isArray(scene.elements)) reasons.push("Missing Excalidraw elements array");
  if (!scene.appState || typeof scene.appState !== "object" || Array.isArray(scene.appState)) {
    reasons.push("Missing Excalidraw appState object");
  }

  const elements = Array.isArray(scene.elements) ? (scene.elements as ExcalidrawElement[]) : [];
  const active = elements.filter(
    (element) => element && typeof element === "object" && element.isDeleted !== true,
  );
  if (active.length === 0) reasons.push("Excalidraw canvas has no active elements");

  const boxes: RectBox[] = [];
  let connectorCount = 0;
  const directedArrows: DirectedArrow[] = [];
  const textNodes: TextNode[] = [];
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  const includeBounds = (x1: number, y1: number, x2: number, y2: number) => {
    minX = Math.min(minX, x1, x2);
    minY = Math.min(minY, y1, y2);
    maxX = Math.max(maxX, x1, x2);
    maxY = Math.max(maxY, y1, y2);
  };

  for (const element of active) {
    const type = typeof element.type === "string" ? element.type : "";
    const id = typeof element.id === "string" && element.id.trim() ? element.id : undefined;
    const x = isFiniteNumber(element.x) ? element.x : undefined;
    const y = isFiniteNumber(element.y) ? element.y : undefined;
    const width = isFiniteNumber(element.width) ? element.width : undefined;
    const height = isFiniteNumber(element.height) ? element.height : undefined;

    if (
      BOX_TYPES.has(type) &&
      isElementVisible(element, "box") &&
      x !== undefined &&
      y !== undefined &&
      width !== undefined &&
      height !== undefined
    ) {
      const absW = Math.abs(width);
      const absH = Math.abs(height);
      if (absW >= 20 && absH >= 15) {
        const x1 = Math.min(x, x + width);
        const y1 = Math.min(y, y + height);
        const x2 = Math.max(x, x + width);
        const y2 = Math.max(y, y + height);
        boxes.push({
          id,
          x1,
          y1,
          x2,
          y2,
          cx: (x1 + x2) / 2,
          cy: (y1 + y2) / 2,
          width: absW,
          height: absH,
        });
        includeBounds(x1, y1, x2, y2);
      }
    } else if (
      CONNECTOR_TYPES.has(type) &&
      isElementVisible(element, "connector") &&
      x !== undefined &&
      y !== undefined
    ) {
      const points = parsePoints(element.points);
      const length = polylineLength(points);
      if (points.length >= 2 && length >= 20) {
        connectorCount += 1;
        const first = points[0]!;
        const last = points[points.length - 1]!;
        const startPt: [number, number] = [x + first[0], y + first[1]];
        const endPt: [number, number] = [x + last[0], y + last[1]];
        for (const [px, py] of points) includeBounds(x + px, y + py, x + px, y + py);

        if (type === "arrow") {
          const hasStartHead =
            typeof element.startArrowhead === "string" && element.startArrowhead.trim().length > 0;
          const hasEndHead =
            element.endArrowhead === undefined
              ? true
              : typeof element.endArrowhead === "string" && element.endArrowhead.trim().length > 0;
          if (hasStartHead !== hasEndHead) {
            const startBindingId = bindingElementId(element.startBinding);
            const endBindingId = bindingElementId(element.endBinding);
            directedArrows.push(
              hasEndHead
                ? {
                    tail: startPt,
                    head: endPt,
                    length,
                    tailBindingId: startBindingId,
                    headBindingId: endBindingId,
                  }
                : {
                    tail: endPt,
                    head: startPt,
                    length,
                    tailBindingId: endBindingId,
                    headBindingId: startBindingId,
                  },
            );
          }
        }
      }
    } else if (type === "text" && isElementVisible(element, "text")) {
      const rawText =
        typeof element.text === "string" && element.text.trim()
          ? element.text
          : typeof element.originalText === "string"
            ? element.originalText
            : "";
      const normalized = normalizeLabel(rawText);
      if (normalized) {
        const containerId =
          typeof element.containerId === "string" && element.containerId.trim()
            ? element.containerId
            : undefined;
        const cx = x !== undefined ? (width !== undefined ? x + width / 2 : x) : undefined;
        const cy = y !== undefined ? (height !== undefined ? y + height / 2 : y) : undefined;
        textNodes.push({ raw: rawText.trim(), normalized, containerId, cx, cy });
      }
      if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
        includeBounds(x, y, x + width, y + height);
      }
    }
  }

  // Count spatially distinct boxes (centers separated by at least 30px) to reject stacked copies.
  const distinctBoxes: RectBox[] = [];
  for (const box of boxes) {
    if (
      distinctBoxes.every(
        (existing) => Math.hypot(box.cx - existing.cx, box.cy - existing.cy) >= 30,
      )
    ) {
      distinctBoxes.push(box);
    }
  }

  if (distinctBoxes.length < 2) {
    reasons.push(`Expected at least 2 distinct visible shape boxes, found ${distinctBoxes.length}`);
  }
  if (directedArrows.length < 1) {
    reasons.push(
      "Expected at least 1 visible single-headed arrow (>= 20px; undirected lines, headless arrows, and bidirectional arrows do not qualify)",
    );
  }

  // Match each required label as a whole label associated with its own distinct box.
  const labelsFound: string[] = [];
  const labelsMissing: string[] = [];
  const labelCaseMismatches: string[] = [];
  const assignedBoxes = new Map<string, RectBox>();
  const usedBoxIndices = new Set<number>();

  const findAssociatedBox = (node: TextNode): number => {
    if (node.containerId) {
      const boundIdx = distinctBoxes.findIndex((box) => box.id === node.containerId);
      if (boundIdx >= 0) {
        const box = distinctBoxes[boundIdx]!;
        if (
          node.cx === undefined ||
          node.cy === undefined ||
          distancePointToBox(node.cx, node.cy, box) <= 80
        ) {
          return boundIdx;
        }
      }
    }
    if (node.cx === undefined || node.cy === undefined) return -1;
    let bestIdx = -1;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < distinctBoxes.length; i += 1) {
      const dist = distancePointToBox(node.cx, node.cy, distinctBoxes[i]!);
      if (dist <= 24 && dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return bestIdx;
  };

  for (const label of requiredLabels) {
    const target = normalizeLabel(label);
    if (!target) continue;
    const exactMatches = textNodes.filter((node) => node.normalized === target);
    let matchedBoxIdx = -1;
    let matchedRaw: string | undefined;
    for (const node of exactMatches) {
      const boxIdx = findAssociatedBox(node);
      if (boxIdx >= 0 && !usedBoxIndices.has(boxIdx)) {
        matchedBoxIdx = boxIdx;
        matchedRaw = node.raw;
        // A different capitalization can explain a failure, but it should
        // not hide a later exact match associated with an eligible box.
        if (!exactCase || labelWords(node.raw) === labelWords(label)) break;
      }
    }
    if (matchedBoxIdx >= 0) {
      usedBoxIndices.add(matchedBoxIdx);
      assignedBoxes.set(label, distinctBoxes[matchedBoxIdx]!);
      labelsFound.push(label);
      if (matchedRaw !== undefined && labelWords(matchedRaw) !== labelWords(label)) {
        labelCaseMismatches.push(label);
        if (exactCase) reasons.push(`Label "${label}" has the wrong capitalization`);
      }
    } else {
      labelsMissing.push(label);
      if (exactMatches.length > 0) {
        reasons.push(
          `Label "${label}" is not associated with its own distinct box (floating or sharing a box with another label)`,
        );
      }
    }
  }
  if (labelsMissing.length > 0) {
    reasons.push(`Missing required distinct-box drawing labels: ${labelsMissing.join(", ")}`);
  }

  let leftToRightOk = requiredLabels.length < 2;
  let arrowDirectionOk = false;
  let connectorSpansBoxes = false;

  const arrowConnectsOrdered = (
    arrow: DirectedArrow,
    fromBox: RectBox,
    toBox: RectBox,
  ): boolean => {
    if (arrow.tailBindingId && fromBox.id && arrow.tailBindingId !== fromBox.id) return false;
    if (arrow.headBindingId && toBox.id && arrow.headBindingId !== toBox.id) return false;
    const gap = Math.max(0, toBox.x1 - fromBox.x2);
    const margin = Math.min(60, Math.max(35, gap * 0.25));
    const tailToFrom = distancePointToBox(arrow.tail[0], arrow.tail[1], fromBox);
    const tailToTo = distancePointToBox(arrow.tail[0], arrow.tail[1], toBox);
    const headToTo = distancePointToBox(arrow.head[0], arrow.head[1], toBox);
    const headToFrom = distancePointToBox(arrow.head[0], arrow.head[1], fromBox);
    return (
      tailToFrom <= margin &&
      headToTo <= margin &&
      tailToFrom < tailToTo &&
      headToTo < headToFrom &&
      arrow.head[0] > arrow.tail[0]
    );
  };

  if (requiredLabels.length >= 2) {
    const leftBox = assignedBoxes.get(requiredLabels[0]!);
    const rightBox = assignedBoxes.get(requiredLabels[1]!);
    if (leftBox && rightBox) {
      const horizOverlap = Math.max(
        0,
        Math.min(leftBox.x2, rightBox.x2) - Math.max(leftBox.x1, rightBox.x1),
      );
      leftToRightOk =
        leftBox.cx < rightBox.cx &&
        rightBox.cx - leftBox.cx >= 30 &&
        horizOverlap < Math.min(leftBox.width, rightBox.width) * 0.5;
      if (!leftToRightOk) {
        reasons.push(
          `Expected "${requiredLabels[0]}" box to be positioned cleanly to the left of "${requiredLabels[1]}" box`,
        );
      }

      if (directedArrows.some((arrow) => arrowConnectsOrdered(arrow, leftBox, rightBox))) {
        connectorSpansBoxes = true;
        arrowDirectionOk = true;
      } else if (directedArrows.length > 0) {
        reasons.push(
          `No directed arrow connects "${requiredLabels[0]}" box to "${requiredLabels[1]}" box from left to right`,
        );
      }
    }
  } else if (distinctBoxes.length >= 2 && directedArrows.length >= 1) {
    for (const arrow of directedArrows) {
      for (let i = 0; i < distinctBoxes.length; i += 1) {
        for (let j = 0; j < distinctBoxes.length; j += 1) {
          if (i === j) continue;
          const a = distinctBoxes[i]!;
          const b = distinctBoxes[j]!;
          if (a.cx < b.cx && arrowConnectsOrdered(arrow, a, b)) {
            connectorSpansBoxes = true;
            arrowDirectionOk = true;
          }
        }
      }
    }
    if (!connectorSpansBoxes) {
      reasons.push("Directed arrow does not connect two distinct boxes left to right");
    }
  }

  const boundingBox =
    Number.isFinite(minX) && Number.isFinite(minY) && Number.isFinite(maxX) && Number.isFinite(maxY)
      ? { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY }
      : undefined;

  return {
    ok: reasons.length === 0,
    reasons,
    version,
    source: typeof scene.source === "string" ? scene.source : undefined,
    activeElementCount: active.length,
    boxCount: boxes.length,
    distinctBoxCount: distinctBoxes.length,
    connectorCount,
    directedArrowCount: directedArrows.length,
    connectorSpansBoxes,
    arrowDirectionOk,
    leftToRightOk,
    labelsFound,
    labelsMissing,
    labelCaseMismatches,
    boundingBox,
  };
}

type DecodedPng = {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  rgba: Uint8Array;
  embeddedExcalidrawRaw?: string;
  embeddedExcalidrawError?: string;
};

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodeEmbeddedExcalidrawPayload(rawText: string): string | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;
  try {
    const outer = JSON.parse(trimmed) as Record<string, unknown>;
    if (outer.type === "excalidraw") return trimmed;
    if (typeof outer.encoded === "string") {
      if (outer.compressed === true) {
        const rawBytes = Uint8Array.from(outer.encoded, (char) => char.charCodeAt(0) & 0xff);
        return inflateSync(rawBytes).toString("utf8");
      }
      return outer.encoded;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function decodePng(bytes: Uint8Array): { png?: DecodedPng; error?: string } {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buffer.length < 33 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { error: "Invalid PNG signature" };
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawIhdr = false;
  let sawIend = false;
  let palette: Buffer | undefined;
  let transparency: Buffer | undefined;
  const idatChunks: Buffer[] = [];
  let embeddedExcalidrawRaw: string | undefined;
  let embeddedExcalidrawError: string | undefined;

  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;
    if (crcEnd > buffer.length) return { error: `Truncated PNG chunk ${type}` };

    const expectedCrc = buffer.readUInt32BE(dataEnd);
    const actualCrc = crc32(buffer.subarray(offset + 4, dataEnd)) >>> 0;
    if (actualCrc !== expectedCrc) return { error: `CRC mismatch in PNG chunk ${type}` };

    const data = buffer.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      if (length !== 13 || sawIhdr) return { error: "Invalid PNG IHDR chunk" };
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      const compression = data[10]!;
      const filter = data[11]!;
      interlace = data[12]!;
      if (width <= 0 || height <= 0 || compression !== 0 || filter !== 0) {
        return { error: "Unsupported PNG IHDR parameters" };
      }
      sawIhdr = true;
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      transparency = data;
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "tEXt") {
      const nul = data.indexOf(0);
      if (nul > 0) {
        const keyword = data.subarray(0, nul).toString("latin1");
        if (keyword === "application/vnd.excalidraw+json") {
          const rawBuf = data.subarray(nul + 1);
          const decoded =
            decodeEmbeddedExcalidrawPayload(rawBuf.toString("utf8")) ??
            decodeEmbeddedExcalidrawPayload(rawBuf.toString("latin1"));
          if (decoded === undefined) {
            embeddedExcalidrawError = "Corrupt or unreadable tEXt Excalidraw metadata";
          } else {
            embeddedExcalidrawRaw = decoded;
          }
        }
      }
    } else if (type === "iTXt") {
      const nul = data.indexOf(0);
      if (nul > 0) {
        const keyword = data.subarray(0, nul).toString("latin1");
        if (keyword === "application/vnd.excalidraw+json" && nul + 3 < data.length) {
          const compressionFlag = data[nul + 1]!;
          const langEnd = data.indexOf(0, nul + 3);
          const translatedEnd = langEnd >= 0 ? data.indexOf(0, langEnd + 1) : -1;
          if (translatedEnd >= 0) {
            const payload = data.subarray(translatedEnd + 1);
            try {
              const text =
                compressionFlag === 1
                  ? inflateSync(payload).toString("utf8")
                  : payload.toString("utf8");
              const decoded = decodeEmbeddedExcalidrawPayload(text);
              if (decoded === undefined) {
                embeddedExcalidrawError = "Corrupt or unreadable iTXt Excalidraw metadata";
              } else {
                embeddedExcalidrawRaw = decoded;
              }
            } catch {
              return { error: "Corrupt compressed iTXt Excalidraw metadata" };
            }
          } else {
            embeddedExcalidrawError = "Malformed iTXt Excalidraw metadata header";
          }
        }
      }
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
    offset = crcEnd;
  }

  if (!sawIhdr || !sawIend || idatChunks.length === 0) {
    return { error: "Incomplete PNG stream (missing IHDR, IDAT, or IEND)" };
  }
  if (bitDepth !== 8 || interlace !== 0) {
    return { error: `Unsupported PNG format (bitDepth=${bitDepth}, interlace=${interlace})` };
  }

  const channelsByColorType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsByColorType[colorType];
  if (!channels) return { error: `Unsupported PNG colorType=${colorType}` };
  if (colorType === 3 && !palette) return { error: "Indexed PNG missing PLTE palette" };

  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks));
  } catch {
    return { error: "Failed to decompress PNG IDAT stream" };
  }

  const stride = width * channels;
  const expectedLength = (stride + 1) * height;
  if (inflated.length !== expectedLength) {
    return { error: `Unexpected decompressed PNG size (${inflated.length} vs ${expectedLength})` };
  }

  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[y * (stride + 1)]!;
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = inflated[srcRow + x]!;
      const left = x >= channels ? raw[dstRow + x - channels]! : 0;
      const up = y > 0 ? raw[dstRow - stride + x]! : 0;
      const upLeft = y > 0 && x >= channels ? raw[dstRow - stride + x - channels]! : 0;
      let decoded: number;
      if (filter === 0) decoded = value;
      else if (filter === 1) decoded = (value + left) & 0xff;
      else if (filter === 2) decoded = (value + up) & 0xff;
      else if (filter === 3) decoded = (value + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) decoded = (value + paethPredictor(left, up, upLeft)) & 0xff;
      else return { error: `Unknown PNG scanline filter ${filter}` };
      raw[dstRow + x] = decoded;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const out = i * 4;
    if (colorType === 6) {
      rgba[out] = raw[out]!;
      rgba[out + 1] = raw[out + 1]!;
      rgba[out + 2] = raw[out + 2]!;
      rgba[out + 3] = raw[out + 3]!;
    } else if (colorType === 2) {
      const src = i * 3;
      rgba[out] = raw[src]!;
      rgba[out + 1] = raw[src + 1]!;
      rgba[out + 2] = raw[src + 2]!;
      rgba[out + 3] = 255;
    } else if (colorType === 0) {
      const gray = raw[i]!;
      rgba[out] = gray;
      rgba[out + 1] = gray;
      rgba[out + 2] = gray;
      rgba[out + 3] = 255;
    } else if (colorType === 4) {
      const src = i * 2;
      const gray = raw[src]!;
      rgba[out] = gray;
      rgba[out + 1] = gray;
      rgba[out + 2] = gray;
      rgba[out + 3] = raw[src + 1]!;
    } else if (colorType === 3 && palette) {
      const idx = raw[i]!;
      const p = idx * 3;
      rgba[out] = palette[p] ?? 0;
      rgba[out + 1] = palette[p + 1] ?? 0;
      rgba[out + 2] = palette[p + 2] ?? 0;
      rgba[out + 3] = transparency && idx < transparency.length ? transparency[idx]! : 255;
    }
  }

  return {
    png: {
      width,
      height,
      bitDepth,
      colorType,
      rgba,
      embeddedExcalidrawRaw,
      embeddedExcalidrawError,
    },
  };
}

function detectBackground(
  rgba: Uint8Array,
  width: number,
  height: number,
): [number, number, number, number] {
  const counts = new Map<string, { color: [number, number, number, number]; count: number }>();
  const sample = (x: number, y: number) => {
    const idx = (y * width + x) * 4;
    // Quantize slightly so subtle anti-aliasing doesn't fragment the border mode.
    const r = rgba[idx]! & 0xf8;
    const g = rgba[idx + 1]! & 0xf8;
    const b = rgba[idx + 2]! & 0xf8;
    const a = rgba[idx + 3]! < 32 ? 0 : 255;
    const key = `${r},${g},${b},${a}`;
    const current = counts.get(key);
    if (current) current.count += 1;
    else counts.set(key, { color: [rgba[idx]!, rgba[idx + 1]!, rgba[idx + 2]!, a], count: 1 });
  };

  const stepX = Math.max(1, Math.floor(width / 32));
  const stepY = Math.max(1, Math.floor(height / 32));
  for (let x = 0; x < width; x += stepX) {
    sample(x, 0);
    sample(x, height - 1);
  }
  for (let y = 0; y < height; y += stepY) {
    sample(0, y);
    sample(width - 1, y);
  }

  let best: { color: [number, number, number, number]; count: number } | undefined;
  for (const entry of counts.values()) {
    if (!best || entry.count > best.count) best = entry;
  }
  return best?.color ?? [255, 255, 255, 255];
}

function measureInk(
  rgba: Uint8Array,
  width: number,
  height: number,
  bounds?: { x0: number; y0: number; x1: number; y1: number },
) {
  const [bgR, bgG, bgB, bgA] = detectBackground(rgba, width, height);
  const x0 = bounds?.x0 ?? 0;
  const y0 = bounds?.y0 ?? 0;
  const x1 = bounds?.x1 ?? width;
  const y1 = bounds?.y1 ?? height;
  const cropW = Math.max(1, x1 - x0);
  const cropH = Math.max(1, y1 - y0);
  const mask = new Uint8Array(cropW * cropH);

  let inkPixelCount = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const idx = (y * width + x) * 4;
      const r = rgba[idx]!;
      const g = rgba[idx + 1]!;
      const b = rgba[idx + 2]!;
      const a = rgba[idx + 3]!;
      const isInk =
        bgA === 0
          ? a > 32
          : a > 32 && Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB) > 30;
      if (isInk) {
        mask[(y - y0) * cropW + (x - x0)] = 1;
        inkPixelCount += 1;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  let edgeTransitions = 0;
  for (let y = 0; y < cropH; y += 1) {
    for (let x = 0; x < cropW; x += 1) {
      const value = mask[y * cropW + x]!;
      if (x + 1 < cropW && value !== mask[y * cropW + x + 1]!) edgeTransitions += 1;
      if (y + 1 < cropH && value !== mask[(y + 1) * cropW + x]!) edgeTransitions += 1;
    }
  }

  const inkBounds =
    inkPixelCount > 0
      ? { minX, minY, maxX, maxY, width: maxX - minX + 1, height: maxY - minY + 1 }
      : undefined;

  return {
    mask,
    cropW,
    cropH,
    inkPixelCount,
    inkRatio: inkPixelCount / (cropW * cropH),
    edgeTransitions,
    inkBounds,
  };
}

function checkTwoBoxDiagramStructure(
  mask: Uint8Array,
  imageWidth: number,
  inkBounds: {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    width: number;
    height: number;
  },
  inkPixelCount: number,
): string[] {
  const reasons: string[] = [];
  const { minX, minY, width: W, height: H } = inkBounds;
  if (W < 100 || H < 28) {
    reasons.push(`PNG diagram bounds too small for two labeled boxes and arrow (${W}x${H})`);
    return reasons;
  }
  if (W <= H * 1.15) {
    reasons.push(`PNG diagram is not wider than tall for a left-to-right layout (${W}x${H})`);
  }

  const colCount = new Uint32Array(W);
  const colMinY = new Int32Array(W).fill(H);
  const colMaxY = new Int32Array(W).fill(-1);

  for (let relY = 0; relY < H; relY += 1) {
    const rowOffset = (minY + relY) * imageWidth + minX;
    for (let relX = 0; relX < W; relX += 1) {
      if (mask[rowOffset + relX] === 1) {
        colCount[relX] = colCount[relX]! + 1;
        if (relY < colMinY[relX]!) colMinY[relX] = relY;
        if (relY > colMaxY[relX]!) colMaxY[relX] = relY;
      }
    }
  }

  const measureBand = (xStart: number, xEnd: number) => {
    let bandInk = 0;
    let bandMinY = H;
    let bandMaxY = -1;
    for (let x = xStart; x < xEnd; x += 1) {
      if (colCount[x]! > 0) {
        bandInk += colCount[x]!;
        if (colMinY[x]! < bandMinY) bandMinY = colMinY[x]!;
        if (colMaxY[x]! > bandMaxY) bandMaxY = colMaxY[x]!;
      }
    }
    return { bandInk, span: bandMaxY >= bandMinY ? bandMaxY - bandMinY + 1 : 0 };
  };

  const leftEnd = Math.max(1, Math.floor(W * 0.35));
  const rightStart = Math.min(W - 1, Math.ceil(W * 0.65));
  const left = measureBand(0, leftEnd);
  const right = measureBand(rightStart, W);
  const minBandInk = Math.max(40, Math.floor(inkPixelCount * 0.1));

  if (left.bandInk < minBandInk || left.span < H * 0.45) {
    reasons.push(
      `PNG lacks a left-side box structure (leftInk=${left.bandInk}, leftVerticalSpan=${left.span}/${H})`,
    );
  }
  if (right.bandInk < minBandInk || right.span < H * 0.45) {
    reasons.push(
      `PNG lacks a right-side box structure (rightInk=${right.bandInk}, rightVerticalSpan=${right.span}/${H})`,
    );
  }

  // Detect wide empty vertical cut (two boxes with no connecting arrow).
  const midStart = Math.floor(W * 0.2);
  const midEnd = Math.ceil(W * 0.8);
  let emptyRun = 0;
  let maxEmptyRun = 0;
  for (let x = midStart; x < midEnd; x += 1) {
    if ((colCount[x] ?? 0) === 0) {
      emptyRun += 1;
      if (emptyRun > maxEmptyRun) maxEmptyRun = emptyRun;
    } else {
      emptyRun = 0;
    }
  }
  const maxAllowedGap = Math.max(24, Math.floor(W * 0.15));
  if (maxEmptyRun >= maxAllowedGap) {
    reasons.push(
      `PNG has an empty ${maxEmptyRun}px vertical gap between left and right shapes (missing connector)`,
    );
  }

  // Detect single enclosing box or solid block (no interior connector valley between two boxes).
  const valleyStart = Math.floor(W * 0.22);
  const valleyEnd = Math.ceil(W * 0.78);
  let valleyColumns = 0;
  let valleyInkColumns = 0;
  for (let x = valleyStart; x < valleyEnd; x += 1) {
    const spansFullHeight = colCount[x]! > 0 && colMinY[x]! <= 3 && colMaxY[x]! >= H - 4;
    if (!spansFullHeight) {
      valleyColumns += 1;
      if (colCount[x]! > 0) valleyInkColumns += 1;
    }
  }
  const minValleyColumns = Math.max(6, Math.floor(W * 0.05));
  if (valleyColumns < minValleyColumns || valleyInkColumns < 4) {
    reasons.push(
      `PNG lacks two separated boxes joined by an interior connector (valleyColumns=${valleyColumns}, connectorColumns=${valleyInkColumns})`,
    );
  }

  return reasons;
}

export function verifyPngDrawing(
  bytes: Uint8Array,
  requiredLabels: readonly string[] = ["Intake", "Ship"],
  options?: { layout?: "two-box-diagram" | "any" },
): PngDrawingCheck {
  const decoded = decodePng(bytes);
  if (!decoded.png) {
    return {
      ok: false,
      reasons: [decoded.error ?? "Invalid PNG"],
      inkPixelCount: 0,
      inkRatio: 0,
      edgeTransitions: 0,
      labelsVerified: "unverified_raster_only",
    };
  }

  const {
    width,
    height,
    bitDepth,
    colorType,
    rgba,
    embeddedExcalidrawRaw,
    embeddedExcalidrawError,
  } = decoded.png;
  const reasons: string[] = [];
  if (width < 64 || height < 64) {
    reasons.push(`PNG dimensions too small for genuine drawing (${width}x${height})`);
  }

  const metrics = measureInk(rgba, width, height);
  if (metrics.inkPixelCount < 150) {
    reasons.push(`PNG has too few drawing pixels (${metrics.inkPixelCount})`);
  }
  if (metrics.inkRatio < 0.002) {
    reasons.push(`PNG appears blank (inkRatio=${metrics.inkRatio.toFixed(5)})`);
  }
  if (metrics.inkRatio > 0.85) {
    reasons.push(`PNG appears uniformly filled (inkRatio=${metrics.inkRatio.toFixed(3)})`);
  }
  if (!metrics.inkBounds || metrics.inkBounds.width < 40 || metrics.inkBounds.height < 20) {
    reasons.push("PNG drawing bounding box is too small to represent a diagram");
  }
  if (metrics.edgeTransitions < 100) {
    reasons.push(
      `PNG lacks diagram stroke/shape structure (edgeTransitions=${metrics.edgeTransitions})`,
    );
  }

  const layout = options?.layout ?? "two-box-diagram";
  if (layout === "two-box-diagram" && metrics.inkBounds) {
    reasons.push(
      ...checkTwoBoxDiagramStructure(metrics.mask, width, metrics.inkBounds, metrics.inkPixelCount),
    );
  }

  if (embeddedExcalidrawError) {
    reasons.push(embeddedExcalidrawError);
  }

  let embeddedScene: ExcalidrawSceneCheck | undefined;
  let labelsVerified: PngDrawingCheck["labelsVerified"] = "unverified_raster_only";
  if (embeddedExcalidrawRaw !== undefined) {
    embeddedScene = verifyExcalidrawScene(embeddedExcalidrawRaw, requiredLabels);
    if (!embeddedScene.ok) {
      reasons.push(`Embedded Excalidraw scene failed: ${embeddedScene.reasons.join("; ")}`);
    } else if (requiredLabels.length > 0) {
      labelsVerified = "embedded_scene";
    }
  }

  return {
    ok: reasons.length === 0,
    reasons,
    width,
    height,
    bitDepth,
    colorType,
    inkPixelCount: metrics.inkPixelCount,
    inkRatio: Number(metrics.inkRatio.toFixed(6)),
    edgeTransitions: metrics.edgeTransitions,
    inkBounds: metrics.inkBounds,
    labelsVerified,
    embeddedScene,
  };
}

/**
 * Verify an actual on-screen canvas transition between a pre-reopen screenshot and a post-reopen
 * screenshot, rejecting identical/stale captures of an already-open canvas.
 */
export function comparePngOnScreenChange(
  beforeBytes: Uint8Array,
  afterBytes: Uint8Array,
): OnScreenChangeCheck {
  const before = decodePng(beforeBytes);
  const after = decodePng(afterBytes);
  const reasons: string[] = [];
  if (!before.png) reasons.push(`Invalid before-reopen PNG: ${before.error ?? "decode failed"}`);
  if (!after.png) reasons.push(`Invalid after-reopen PNG: ${after.error ?? "decode failed"}`);
  if (!before.png || !after.png) {
    return {
      ok: false,
      reasons,
      sameDimensions: false,
      changedPixelCount: 0,
      changedRatio: 0,
      beforeBlankOk: false,
    };
  }

  const beforeBlankOk = verifyPngBlankCanvas(beforeBytes).ok;
  const sameDimensions =
    before.png.width === after.png.width && before.png.height === after.png.height;
  if (!sameDimensions) {
    reasons.push(
      `Before/after reopen screenshots have different dimensions (${before.png.width}x${before.png.height} vs ${after.png.width}x${after.png.height})`,
    );
    return {
      ok: false,
      reasons,
      sameDimensions: false,
      changedPixelCount: 0,
      changedRatio: 0,
      beforeBlankOk,
    };
  }

  const width = before.png.width;
  const height = before.png.height;
  const x0 = Math.floor(width * 0.1);
  const y0 = Math.floor(height * 0.1);
  const x1 = Math.ceil(width * 0.9);
  const y1 = Math.ceil(height * 0.9);
  const totalPixels = Math.max(1, (x1 - x0) * (y1 - y0));

  let changedPixelCount = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const bi = (y * before.png.width + x) * 4;
      const ai = (y * after.png.width + x) * 4;
      const diff =
        Math.abs(before.png.rgba[bi]! - after.png.rgba[ai]!) +
        Math.abs(before.png.rgba[bi + 1]! - after.png.rgba[ai + 1]!) +
        Math.abs(before.png.rgba[bi + 2]! - after.png.rgba[ai + 2]!) +
        Math.abs(before.png.rgba[bi + 3]! - after.png.rgba[ai + 3]!);
      if (diff > 30) changedPixelCount += 1;
    }
  }

  const changedRatio = changedPixelCount / totalPixels;
  if (changedPixelCount < 150 || changedRatio < 0.002) {
    reasons.push(
      `No meaningful on-screen canvas change between before-reopen and after-reopen screenshots (changedPixels=${changedPixelCount}, ratio=${changedRatio.toFixed(5)})`,
    );
  }

  return {
    ok: reasons.length === 0,
    reasons,
    sameDimensions,
    changedPixelCount,
    changedRatio: Number(changedRatio.toFixed(6)),
    beforeBlankOk,
  };
}

/**
 * Verify a pre-call Excalidraw canvas screenshot is genuinely clear in its central canvas region
 * (cropping outer chrome/toolbars on the top/bottom/sides).
 */
export function verifyPngBlankCanvas(bytes: Uint8Array): BlankCanvasCheck {
  const decoded = decodePng(bytes);
  if (!decoded.png) {
    return { ok: false, reasons: [decoded.error ?? "Invalid PNG"], inkRatio: 0 };
  }
  const { width, height, rgba } = decoded.png;
  const reasons: string[] = [];
  if (width < 64 || height < 64) {
    reasons.push(`Canvas screenshot dimensions too small (${width}x${height})`);
  }

  // Inspect the inner 60% canvas area so Excalidraw top/bottom toolbar chrome doesn't trip blankness.
  const crop = {
    x0: Math.floor(width * 0.2),
    y0: Math.floor(height * 0.2),
    x1: Math.ceil(width * 0.8),
    y1: Math.ceil(height * 0.8),
  };
  const metrics = measureInk(rgba, width, height, crop);
  if (metrics.inkRatio > 0.015) {
    reasons.push(
      `Initial Excalidraw canvas does not appear clear (center inkRatio=${metrics.inkRatio.toFixed(4)})`,
    );
  }
  return {
    ok: reasons.length === 0,
    reasons,
    width,
    height,
    inkRatio: Number(metrics.inkRatio.toFixed(6)),
  };
}
