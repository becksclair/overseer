import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const projectRoot = resolve(import.meta.dir, "..");

async function pngMetadata(path: string) {
  const bytes = Buffer.from(await readFile(path));
  expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    colorType: bytes[25],
  };
}

describe("Overseer application icon", () => {
  test("keeps one transparent square orb master", async () => {
    expect(
      await pngMetadata(resolve(projectRoot, "assets/branding/overseer-orb-icon.png")),
    ).toEqual({ width: 512, height: 512, colorType: 6 });
  });

  test("provides a macOS Dock master and both menu-bar scales", async () => {
    const brandingRoot = resolve(projectRoot, "assets/branding");
    for (const [file, size] of [
      ["overseer-mac-icon.png", 1024],
      ["overseer-trayTemplate.png", 18],
      ["overseer-trayTemplate@2x.png", 36],
    ] as const) {
      expect(await pngMetadata(resolve(brandingRoot, file))).toEqual({
        width: size,
        height: size,
        colorType: 6,
      });
    }
  });

  test("provides complete legacy and adaptive Android density sets", async () => {
    for (const [density, launcher, foreground] of [
      ["mdpi", 48, 108],
      ["hdpi", 72, 162],
      ["xhdpi", 96, 216],
      ["xxhdpi", 144, 324],
      ["xxxhdpi", 192, 432],
    ] as const) {
      const root = resolve(projectRoot, `apps/android/android/app/src/main/res/mipmap-${density}`);
      expect(await pngMetadata(resolve(root, "ic_launcher.png"))).toEqual({
        width: launcher,
        height: launcher,
        colorType: 6,
      });
      expect(await pngMetadata(resolve(root, "ic_launcher_round.png"))).toEqual({
        width: launcher,
        height: launcher,
        colorType: 6,
      });
      expect(await pngMetadata(resolve(root, "ic_launcher_foreground.png"))).toEqual({
        width: foreground,
        height: foreground,
        colorType: 6,
      });
    }
  });

  test("wires the master through the desktop runtime", async () => {
    const [buildSource, mainSource, bubbleSource] = await Promise.all(
      [
        "scripts/build-desktop.ts",
        "apps/desktop/src/main-runtime.ts",
        "apps/desktop/src/voice-bubble-main.ts",
      ].map((path) => readFile(resolve(projectRoot, path), "utf8")),
    );
    expect(buildSource).toContain('"assets/branding/overseer-orb-icon.png"');
    expect(buildSource).toContain('resolve(outputRoot, "app-icon.png")');
    expect(mainSource).toContain('icon: path.join(bundleRoot, "app-icon.png")');
    expect(bubbleSource).toContain(
      'nativeImage.createFromPath(path.join(bundleRoot, "app-icon.png"))',
    );
    expect(bubbleSource).not.toContain("createFromDataURL");
  });
});
