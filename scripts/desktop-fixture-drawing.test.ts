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

function createRgbaCanvas(width: number, height: number) {
  const rgba = new Uint8Array(width * height * 4).fill(255);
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
  return { rgba, stroke, rect };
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
  originalText?: string;
  containerId?: string | null;
  points?: Array<[number, number]>;
  startArrowhead?: string | null;
  endArrowhead?: string | null;
  startBinding?: { elementId: string } | null;
  endBinding?: { elementId: string } | null;
  opacity?: number;
  strokeColor?: string;
  backgroundColor?: string;
  strokeWidth?: number;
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

  test("rejects deceptive scenes: disconnected arrow, reversed arrow, undirected line, swapped boxes, combined/substring/floating labels, invisible elements", () => {
    // 1. Disconnected arrow sitting far away from both boxes.
    const disconnected = sampleValidExcalidrawScene();
    disconnected.elements[4] = { ...disconnected.elements[4]!, x: 900, y: 600 };
    const disconnectedRes = verifyExcalidrawScene(disconnected, ["Intake", "Ship"]);
    expect(disconnectedRes.ok).toBe(false);
    expect(disconnectedRes.connectorSpansBoxes).toBe(false);

    // 2. Tiny floating arrow in the middle of a wide gap (fooled old 0.45*distance heuristic).
    const wideFloating = sampleValidExcalidrawScene();
    wideFloating.elements[2] = { ...wideFloating.elements[2]!, x: 800, y: 100 };
    wideFloating.elements[3] = { ...wideFloating.elements[3]!, x: 845, y: 122 };
    wideFloating.elements[4] = {
      ...wideFloating.elements[4]!,
      x: 480,
      y: 135,
      width: 30,
      points: [
        [0, 0],
        [30, 0],
      ],
    };
    expect(verifyExcalidrawScene(wideFloating, ["Intake", "Ship"]).ok).toBe(false);

    // 3. Reversed arrow pointing Ship -> Intake instead of Intake -> Ship.
    const reversedArrow = sampleValidExcalidrawScene();
    reversedArrow.elements[4] = {
      ...reversedArrow.elements[4]!,
      x: 295,
      y: 135,
      width: 90,
      points: [
        [0, 0],
        [-90, 0],
      ],
    };
    expect(verifyExcalidrawScene(reversedArrow, ["Intake", "Ship"]).ok).toBe(false);

    // 4. Undirected line, headless arrow, and bidirectional arrow.
    const lineOnly = sampleValidExcalidrawScene();
    lineOnly.elements[4] = { ...lineOnly.elements[4]!, type: "line" };
    expect(verifyExcalidrawScene(lineOnly, ["Intake", "Ship"]).ok).toBe(false);

    const headlessArrow = sampleValidExcalidrawScene();
    headlessArrow.elements[4] = {
      ...headlessArrow.elements[4]!,
      startArrowhead: null,
      endArrowhead: null,
    };
    expect(verifyExcalidrawScene(headlessArrow, ["Intake", "Ship"]).ok).toBe(false);

    const bidirectionalArrow = sampleValidExcalidrawScene();
    bidirectionalArrow.elements[4] = {
      ...bidirectionalArrow.elements[4]!,
      startArrowhead: "arrow",
      endArrowhead: "arrow",
    };
    expect(verifyExcalidrawScene(bidirectionalArrow, ["Intake", "Ship"]).ok).toBe(false);

    // 5. Boxes swapped horizontally (Ship on the left, Intake on the right).
    const swapped = sampleValidExcalidrawScene();
    swapped.elements[1] = { ...swapped.elements[1]!, text: "Ship" };
    swapped.elements[3] = { ...swapped.elements[3]!, text: "Intake" };
    expect(verifyExcalidrawScene(swapped, ["Intake", "Ship"]).ok).toBe(false);

    // 6. Both labels combined into one text element or placed in the same box.
    const combinedText = sampleValidExcalidrawScene();
    combinedText.elements = combinedText.elements.filter((el) => el.id !== "t2");
    combinedText.elements[1] = { ...combinedText.elements[1]!, text: "Intake Ship" };
    expect(verifyExcalidrawScene(combinedText, ["Intake", "Ship"]).ok).toBe(false);

    const sameBox = sampleValidExcalidrawScene();
    sameBox.elements[3] = { ...sameBox.elements[3]!, x: 95, y: 145 };
    expect(verifyExcalidrawScene(sameBox, ["Intake", "Ship"]).ok).toBe(false);

    // 7. Substring label spoofing ("reintake" / "shipping").
    const substringSpoof = sampleValidExcalidrawScene();
    substringSpoof.elements[1] = { ...substringSpoof.elements[1]!, text: "reintake" };
    substringSpoof.elements[3] = { ...substringSpoof.elements[3]!, text: "shipping" };
    expect(verifyExcalidrawScene(substringSpoof, ["Intake", "Ship"]).ok).toBe(false);

    // 8. Floating labels far away from both boxes.
    const floatingLabels = sampleValidExcalidrawScene();
    floatingLabels.elements[1] = { ...floatingLabels.elements[1]!, x: 90, y: 400 };
    floatingLabels.elements[3] = { ...floatingLabels.elements[3]!, x: 340, y: 400 };
    expect(verifyExcalidrawScene(floatingLabels, ["Intake", "Ship"]).ok).toBe(false);

    // 9. Invisible element (opacity: 0 on box or arrow).
    const invisibleBox = sampleValidExcalidrawScene();
    invisibleBox.elements[2] = { ...invisibleBox.elements[2]!, opacity: 0 };
    expect(verifyExcalidrawScene(invisibleBox, ["Intake", "Ship"]).ok).toBe(false);

    const invisibleArrow = sampleValidExcalidrawScene();
    invisibleArrow.elements[4] = { ...invisibleArrow.elements[4]!, opacity: 0 };
    expect(verifyExcalidrawScene(invisibleArrow, ["Intake", "Ship"]).ok).toBe(false);
  });

  test("accepts bound text, reversed-points startArrowhead pointing right, and reports label case mismatches without silently dropping them", () => {
    const bound = sampleValidExcalidrawScene();
    bound.elements[1] = { ...bound.elements[1]!, containerId: "r1", text: "intake" };
    bound.elements[3] = { ...bound.elements[3]!, containerId: "r2", text: "ship" };
    bound.elements[4] = {
      ...bound.elements[4]!,
      x: 295,
      y: 135,
      points: [
        [0, 0],
        [-90, 0],
      ],
      startArrowhead: "arrow",
      endArrowhead: null,
      startBinding: { elementId: "r2" },
      endBinding: { elementId: "r1" },
    };
    const res = verifyExcalidrawScene(bound, ["Intake", "Ship"]);
    expect(res.ok).toBe(true);
    expect(res.connectorSpansBoxes).toBe(true);
    expect(res.labelCaseMismatches).toEqual(["Intake", "Ship"]);
  });

  test("an exact-case label takes precedence over an earlier folded match", () => {
    const scene = sampleValidExcalidrawScene();
    scene.elements.unshift({ ...scene.elements[1]!, id: "folded", text: "intake" });
    const exact = verifyExcalidrawScene(scene, ["Intake", "Ship"], { exactCase: true });
    expect(exact.ok).toBe(true);
    expect(exact.labelCaseMismatches).toEqual([]);
  });

  test("an exact case requirement still allows a label to wrap inside its box", () => {
    const wrapped = JSON.stringify(sampleValidExcalidrawScene()).replaceAll(
      "Intake",
      "First\\nPass",
    );
    const exact = verifyExcalidrawScene(wrapped, ["First Pass", "Ship"], { exactCase: true });
    expect(exact.ok).toBe(true);
    expect(exact.labelCaseMismatches).toEqual([]);
    const mismatch = verifyExcalidrawScene(wrapped, ["First pass", "Ship"], { exactCase: true });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.labelCaseMismatches).toEqual(["First pass"]);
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

    // Corrupt embedded Excalidraw tEXt metadata must fail rather than silently passing.
    const corruptSceneChunk = pngChunk(
      "tEXt",
      Buffer.concat([
        Buffer.from("application/vnd.excalidraw+json\0", "latin1"),
        Buffer.from("{not-valid-excalidraw-json", "utf8"),
      ]),
    );
    const pngWithCorruptScene = encodeRgbaPng(240, 110, drawBoxDiagramRgba(240, 110), {
      extraChunks: [corruptSceneChunk],
    });
    expect(verifyPngDrawing(pngWithCorruptScene, ["Intake", "Ship"]).ok).toBe(false);
  });

  test("rejects deceptive PNG exports: arrow-only, single-box, and two boxes without a connector", () => {
    // 1. Arrow-only export (selected only the arrow before exporting).
    const arrowOnly = createRgbaCanvas(240, 110);
    for (let x = 30; x <= 210; x += 1) {
      arrowOnly.stroke(x, 54);
      arrowOnly.stroke(x, 55);
    }
    for (let d = 0; d < 14; d += 1) {
      arrowOnly.stroke(210 - d, 54 - d);
      arrowOnly.stroke(210 - d, 55 + d);
    }
    expect(verifyPngDrawing(encodeRgbaPng(240, 110, arrowOnly.rgba)).ok).toBe(false);

    // 2. Single-box export (one rectangle, no second box or arrow).
    const singleBox = createRgbaCanvas(240, 110);
    singleBox.rect(24, 30, 192, 44);
    expect(verifyPngDrawing(encodeRgbaPng(240, 110, singleBox.rgba)).ok).toBe(false);

    // 3. Two boxes with NO connecting arrow between them.
    const twoBoxesNoArrow = createRgbaCanvas(240, 110);
    twoBoxesNoArrow.rect(24, 30, 70, 44);
    twoBoxesNoArrow.rect(146, 30, 70, 44);
    expect(verifyPngDrawing(encodeRgbaPng(240, 110, twoBoxesNoArrow.rgba)).ok).toBe(false);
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
