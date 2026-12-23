import { describe, expect, test } from "bun:test";
import { buildOwnerIdentityHint, ownerFaceLabelFromBox } from "./owner-identity.ts";

const LEFT_BOX = { xMin: 0.05, yMin: 0.2, xMax: 0.25, yMax: 0.8 };
const CENTER_BOX = { xMin: 0.4, yMin: 0.2, xMax: 0.6, yMax: 0.8 };
const RIGHT_BOX = { xMin: 0.75, yMin: 0.2, xMax: 0.95, yMax: 0.8 };

describe("ownerFaceLabelFromBox", () => {
  test("maps normalized box centers to left, center, and right with exact thresholds", () => {
    expect(ownerFaceLabelFromBox(LEFT_BOX)).toBe("left");
    expect(ownerFaceLabelFromBox(CENTER_BOX)).toBe("center");
    expect(ownerFaceLabelFromBox(RIGHT_BOX)).toBe("right");
    expect(ownerFaceLabelFromBox({ xMin: 0.28, xMax: 0.48, yMin: 0, yMax: 1 })).toBe("center");
    expect(ownerFaceLabelFromBox({ xMin: 0.52, xMax: 0.72, yMin: 0, yMax: 1 })).toBe("center");
    expect(ownerFaceLabelFromBox({ xMin: 0.2, xMax: 0.4, yMin: 0, yMax: 1 })).toBe("left");
    expect(ownerFaceLabelFromBox({ xMin: 0.44, xMax: 0.8, yMin: 0, yMax: 1 })).toBe("center");
    expect(ownerFaceLabelFromBox({ xMin: 0.46, xMax: 0.8, yMin: 0, yMax: 1 })).toBe("right");
    expect(ownerFaceLabelFromBox({ xMin: 0.5, xMax: 1, yMin: 0, yMax: 1 })).toBe("right");
  });

  test("handles inverted boxes, clamps out-of-range coordinates, and rejects non-finite boxes", () => {
    expect(ownerFaceLabelFromBox({ xMin: 0.9, xMax: 0.75, yMin: 0, yMax: 1 })).toBe("right");
    expect(ownerFaceLabelFromBox({ xMin: -2, xMax: 0.2, yMin: -1, yMax: 2 })).toBe("left");
    expect(
      ownerFaceLabelFromBox({ xMin: 0.2, xMax: Number.NaN, yMin: 0, yMax: 1 }),
    ).toBeUndefined();
    expect(ownerFaceLabelFromBox(undefined)).toBeUndefined();
  });
});

describe("buildOwnerIdentityHint", () => {
  test("stays idle for no face, an unmatched solo face or invalid counts", () => {
    expect(buildOwnerIdentityHint({ faceCount: 0, atMs: 120 })).toBeNull();
    expect(buildOwnerIdentityHint({ faceCount: 1, atMs: 120 })).toBeNull();
    expect(buildOwnerIdentityHint({ faceCount: 1, ownerFaceIndex: 0.5, atMs: 120 })).toBeNull();
    expect(buildOwnerIdentityHint({ faceCount: -3, atMs: 120 })).toBeNull();
    expect(buildOwnerIdentityHint({ faceCount: Number.NaN, atMs: 120 })).toBeNull();
  });

  test("a solo match can be acknowledged when asked, without claiming authentication", () => {
    const input = { faceCount: 1, ownerFaceIndex: 0, ownerBox: CENTER_BOX, atMs: 120 };
    expect(buildOwnerIdentityHint(input)?.note).toMatch(/Bex.*if asked.*not authentication/i);
    expect(buildOwnerIdentityHint({ ...input, locale: "es-ES" })?.note).toMatch(
      /Bex.*si te preguntan.*no es autenticación/i,
    );
  });

  test("builds an English hint locating Bex among multiple faces", () => {
    const hint = buildOwnerIdentityHint({
      faceCount: 3,
      ownerFaceIndex: 1,
      ownerBox: LEFT_BOX,
      atMs: 450,
    });
    expect(hint).not.toBeNull();
    expect(hint?.faceCount).toBe(3);
    expect(hint?.ownerFaceIndex).toBe(1);
    expect(hint?.ownerBox).toEqual(LEFT_BOX);
    expect(hint?.label).toBe("left");
    expect(hint?.atMs).toBe(450);
    expect(hint?.note).toContain("3 people");
    expect(hint?.note).toContain("Bex");
    expect(hint?.note).toContain("left");
    expect(hint?.note).toContain("never announce recognition");
    expect(
      buildOwnerIdentityHint({
        faceCount: 2,
        ownerFaceIndex: 0,
        atMs: 510,
        mobile: true,
      })?.note,
    ).toMatch(/if asked.*later frames/i);
  });

  test("formats es-ES notes and center/right placement cleanly", () => {
    const center = buildOwnerIdentityHint({
      faceCount: 2,
      ownerFaceIndex: 0,
      ownerBox: CENTER_BOX,
      atMs: 10,
      locale: "es-ES",
    });
    expect(center?.label).toBe("center");
    expect(center?.note).toContain("2 personas");
    expect(center?.note).toContain("del centro");
    expect(center?.note).toContain("Bex");

    const right = buildOwnerIdentityHint({
      faceCount: 2,
      ownerFaceIndex: 1,
      ownerBox: RIGHT_BOX,
      atMs: 20,
      locale: "es-ES",
    });
    expect(right?.label).toBe("right");
    expect(right?.note).toContain("de la derecha");
  });

  test("never emits embeddings, landmarks, or personal guesses and handles missing match info", () => {
    const matchedNoBox = buildOwnerIdentityHint({
      faceCount: 2,
      ownerFaceIndex: 1,
      atMs: 50,
    });
    expect(matchedNoBox?.label).toBeUndefined();
    expect(matchedNoBox?.note).toContain("Bex");
    expect(matchedNoBox?.note).not.toMatch(/landmark|embedding|vector|similarity/iu);

    const unidentified = buildOwnerIdentityHint({ faceCount: 2, atMs: 60 });
    expect(unidentified?.ownerFaceIndex).toBeUndefined();
    expect(unidentified?.label).toBeUndefined();
    expect(unidentified?.note).toContain("do not guess");

    const outOfRangeIndex = buildOwnerIdentityHint({
      faceCount: 2,
      ownerFaceIndex: 5,
      ownerBox: LEFT_BOX,
      atMs: 70,
    });
    expect(outOfRangeIndex?.ownerFaceIndex).toBeUndefined();
    expect(outOfRangeIndex?.ownerBox).toBeUndefined();
    expect(outOfRangeIndex?.label).toBeUndefined();

    const missingIndexWithBox = buildOwnerIdentityHint({
      faceCount: 2,
      ownerBox: LEFT_BOX,
      atMs: 75,
    });
    expect(missingIndexWithBox?.ownerFaceIndex).toBeUndefined();
    expect(missingIndexWithBox?.ownerBox).toBeUndefined();
    expect(missingIndexWithBox?.label).toBeUndefined();
  });

  test("normalizes out-of-bounds boxes before emitting them", () => {
    const hint = buildOwnerIdentityHint({
      faceCount: 2,
      ownerFaceIndex: 0,
      ownerBox: { xMin: -1, yMin: -0.5, xMax: 0.2, yMax: 1.5 },
      atMs: 80,
    });
    expect(hint?.ownerBox).toEqual({ xMin: 0, yMin: 0, xMax: 0.2, yMax: 1 });
    expect(hint?.label).toBe("left");
  });
});

test("both locales separate a frame match from speech, authentication and authority", () => {
  for (const locale of ["en", "es-ES"] as const) {
    const note = buildOwnerIdentityHint({
      locale,
      kind: "match",
      faceCount: 2,
      ownerFaceIndex: 0,
      atMs: 5,
    })!.note;
    expect(note).toMatch(
      locale === "en"
        ? /not authentication.*speaking.*no authority/
        : /No es autenticación.*habla.*no concede autoridad/,
    );
    const loss = buildOwnerIdentityHint({ locale, kind: "lost", faceCount: 0, atMs: 6 })!.note;
    expect(loss).toMatch(locale === "en" ? /no longer current/ : /ya no está vigente/);
  }
});
