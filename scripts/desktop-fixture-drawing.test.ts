import { describe, expect, test } from "bun:test";
import { crc32, deflateSync } from "node:zlib";
import {
  verifyExcalidrawScene,
  verifyPngBlankCanvas,
  verifyPngDrawing,
} from "./desktop-fixture-drawing.ts";

function pngChunk(type: string, data: Buffer = Buffer.alloc(0)): Buffer {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, data.length + 8)) >>> 0, data.length + 8);
  return out;
}

export function encodeRgbaPng(
  width: number,
  height: number,
  rgba: Uint8Array,
  options?: { filter?: number; extraChunks?: Buffer[] },
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 6; // RGBA
  const filter = options?.filter ?? 0;
  const stride = width * 4;
  const scanlines = Buffer.alloc((stride + 1) * height);

  for (let y = 0; y < height; y += 1) {
    const rowOut = y * (stride + 1);
    scanlines[rowOut] = filter;
    const rowSrc = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = rgba[rowSrc + x]!;
      const left = x >= 4 ? rgba[rowSrc + x - 4]! : 0;
      const up = y > 0 ? rgba[rowSrc - stride + x]! : 0;
      const upLeft = y > 0 && x >= 4 ? rgba[rowSrc - stride + x - 4]! : 0;
      let encoded = value;
      if (filter === 1) encoded = (value - left) & 0xff;
      else if (filter === 2) encoded = (value - up) & 0xff;
      else if (filter === 3) encoded = (value - ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        encoded = (value - pred) & 0xff;
      }
      scanlines[rowOut + 1 + x] = encoded;
    }
  }

  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", ihdr),
    ...(options?.extraChunks ?? []),
    pngChunk("IDAT", deflateSync(scanlines)),
    pngChunk("IEND"),
  ]);
}

export function drawBoxDiagramRgba(
  width: number,
  height: number,
  transparentBg = false,
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = 255;
    rgba[i * 4 + 1] = 255;
    rgba[i * 4 + 2] = 255;
    rgba[i * 4 + 3] = transparentBg ? 0 : 255;
  }
  const stroke = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const idx = (y * width + x) * 4;
    rgba[idx] = 24;
    rgba[idx + 1] = 24;
    rgba[idx + 2] = 28;
    rgba[idx + 3] = 255;
  };
  const rect = (x0: number, y0: number, w: number, h: number) => {
    for (let x = x0; x < x0 + w; x += 1) {
      for (let t = 0; t < 2; t += 1) {
        stroke(x, y0 + t);
        stroke(x, y0 + h - 1 - t);
      }
    }
    for (let y = y0; y < y0 + h; y += 1) {
      for (let t = 0; t < 2; t += 1) {
        stroke(x0 + t, y);
        stroke(x0 + w - 1 - t, y);
      }
    }
  };
  // Left box ("Intake"), right box ("Ship"), and connecting arrow.
  rect(24, 30, 70, 44);
  rect(146, 30, 70, 44);
  for (let x = 94; x <= 146; x += 1) {
    stroke(x, 51);
    stroke(x, 52);
  }
  for (let d = 0; d < 8; d += 1) {
    stroke(146 - d, 51 - d);
    stroke(146 - d, 52 + d);
  }
  return rgba;
}

type SampleElement = {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  isDeleted: boolean;
  text?: string;
  points?: Array<[number, number]>;
};

export function sampleValidExcalidrawScene(): {
  type: "excalidraw";
  version: number;
  source: string;
  elements: SampleElement[];
  appState: Record<string, unknown>;
  files: Record<string, unknown>;
} {
  return {
    type: "excalidraw",
    version: 2,
    source: "https://excalidraw.com",
    elements: [
      { id: "r1", type: "rectangle", x: 60, y: 100, width: 140, height: 70, isDeleted: false },
      {
        id: "t1",
        type: "text",
        x: 95,
        y: 122,
        width: 70,
        height: 24,
        text: "Intake",
        isDeleted: false,
      },
      { id: "r2", type: "rectangle", x: 300, y: 100, width: 140, height: 70, isDeleted: false },
      {
        id: "t2",
        type: "text",
        x: 345,
        y: 122,
        width: 50,
        height: 24,
        text: "Ship",
        isDeleted: false,
      },
      {
        id: "a1",
        type: "arrow",
        x: 205,
        y: 135,
        width: 90,
        height: 0,
        points: [
          [0, 0],
          [90, 0],
        ],
        isDeleted: false,
      },
    ],
    appState: { viewBackgroundColor: "#ffffff" },
    files: {},
  };
}

describe("verifyExcalidrawScene", () => {
  test("accepts genuine two-box arrow scene with required labels", () => {
    const result = verifyExcalidrawScene(JSON.stringify(sampleValidExcalidrawScene()), [
      "Intake",
      "Ship",
    ]);
    expect(result.ok).toBe(true);
    expect(result.distinctBoxCount).toBe(2);
    expect(result.connectorCount).toBe(1);
    expect(result.connectorSpansBoxes).toBe(true);
    expect(result.labelsFound).toEqual(["Intake", "Ship"]);
    expect(result.labelsMissing).toEqual([]);
  });

  test("rejects blank, deleted-only, single-box, missing-arrow, and missing-label scenes", () => {
    const empty = verifyExcalidrawScene(
      JSON.stringify({ type: "excalidraw", version: 2, elements: [], appState: {} }),
    );
    expect(empty.ok).toBe(false);

    const deletedOnly = sampleValidExcalidrawScene();
    deletedOnly.elements = deletedOnly.elements.map((el) => ({ ...el, isDeleted: true }));
    expect(verifyExcalidrawScene(deletedOnly).ok).toBe(false);

    const stacked = sampleValidExcalidrawScene();
    stacked.elements[2] = { ...stacked.elements[2]!, x: 65, y: 104 };
    expect(verifyExcalidrawScene(stacked).ok).toBe(false);

    const noArrow = sampleValidExcalidrawScene();
    noArrow.elements = noArrow.elements.filter((el) => el.type !== "arrow");
    expect(verifyExcalidrawScene(noArrow).ok).toBe(false);

    const wrongLabel = sampleValidExcalidrawScene();
    wrongLabel.elements = wrongLabel.elements.map((el) =>
      el.id === "t2" ? { ...el, text: "Draft" } : el,
    );
    const wrongResult = verifyExcalidrawScene(wrongLabel, ["Intake", "Ship"]);
    expect(wrongResult.ok).toBe(false);
    expect(wrongResult.labelsMissing).toEqual(["Ship"]);

    expect(verifyExcalidrawScene("{not valid json").ok).toBe(false);
  });
});

describe("verifyPngDrawing and verifyPngBlankCanvas", () => {
  test("accepts genuine diagram PNG across PNG filter modes and transparent backgrounds", () => {
    const rgba = drawBoxDiagramRgba(240, 110);
    for (const filter of [0, 1, 2, 3, 4]) {
      const png = encodeRgbaPng(240, 110, rgba, { filter });
      const check = verifyPngDrawing(png);
      expect(check.ok).toBe(true);
      expect(check.width).toBe(240);
      expect(check.height).toBe(110);
      expect(check.edgeTransitions).toBeGreaterThanOrEqual(100);
    }

    const transparentPng = encodeRgbaPng(240, 110, drawBoxDiagramRgba(240, 110, true));
    expect(verifyPngDrawing(transparentPng).ok).toBe(true);
  });

  test("rejects blank, solid, tiny, corrupted-CRC, and non-PNG files", () => {
    const white = new Uint8Array(240 * 110 * 4).fill(255);
    expect(verifyPngDrawing(encodeRgbaPng(240, 110, white)).ok).toBe(false);

    const tiny = drawBoxDiagramRgba(32, 32);
    expect(verifyPngDrawing(encodeRgbaPng(32, 32, tiny)).ok).toBe(false);

    const valid = encodeRgbaPng(240, 110, drawBoxDiagramRgba(240, 110));
    const corrupted = Buffer.from(valid);
    const targetIndex = corrupted.length - 20;
    corrupted[targetIndex] = (corrupted[targetIndex] ?? 0) ^ 0xff;
    expect(verifyPngDrawing(corrupted).ok).toBe(false);

    expect(verifyPngDrawing(Buffer.from("not a png file")).ok).toBe(false);
  });

  test("validates embedded Excalidraw scene metadata inside PNG tEXt chunks", () => {
    const validScenePayload = JSON.stringify({
      version: "2",
      encoding: "bstring",
      compressed: true,
      encoded: Array.from(
        deflateSync(Buffer.from(JSON.stringify(sampleValidExcalidrawScene()), "utf8")),
        (byte) => String.fromCharCode(byte),
      ).join(""),
    });
    const textChunk = pngChunk(
      "tEXt",
      Buffer.concat([
        Buffer.from("application/vnd.excalidraw+json\0", "latin1"),
        Buffer.from(validScenePayload, "utf8"),
      ]),
    );
    const pngWithScene = encodeRgbaPng(240, 110, drawBoxDiagramRgba(240, 110), {
      extraChunks: [textChunk],
    });
    const okResult = verifyPngDrawing(pngWithScene, ["Intake", "Ship"]);
    expect(okResult.ok).toBe(true);
    expect(okResult.embeddedScene?.ok).toBe(true);

    const emptySceneChunk = pngChunk(
      "tEXt",
      Buffer.concat([
        Buffer.from("application/vnd.excalidraw+json\0", "latin1"),
        Buffer.from(
          JSON.stringify({ type: "excalidraw", version: 2, elements: [], appState: {} }),
          "utf8",
        ),
      ]),
    );
    const pngWithEmptyScene = encodeRgbaPng(240, 110, drawBoxDiagramRgba(240, 110), {
      extraChunks: [emptySceneChunk],
    });
    const badResult = verifyPngDrawing(pngWithEmptyScene, ["Intake", "Ship"]);
    expect(badResult.ok).toBe(false);
    expect(badResult.embeddedScene?.ok).toBe(false);
  });

  test("verifyPngBlankCanvas distinguishes empty canvas from pre-drawn canvas", () => {
    const blank = new Uint8Array(240 * 110 * 4).fill(255);
    // Simulate a thin top toolbar strip (outside the central 60% crop).
    for (let y = 0; y < 10; y += 1) {
      for (let x = 20; x < 220; x += 1) {
        const idx = (y * 240 + x) * 4;
        blank[idx] = 40;
        blank[idx + 1] = 40;
        blank[idx + 2] = 40;
      }
    }
    expect(verifyPngBlankCanvas(encodeRgbaPng(240, 110, blank)).ok).toBe(true);

    const drawn = drawBoxDiagramRgba(240, 110);
    expect(verifyPngBlankCanvas(encodeRgbaPng(240, 110, drawn)).ok).toBe(false);
  });
});
