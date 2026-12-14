import { describe, expect, test } from "bun:test";
import { resolveVoiceOrbState } from "@overseer/ui";
import { readFile } from "node:fs/promises";

describe("resolveVoiceOrbState", () => {
  test("maps inactive, starting, listening, thinking, and speaking states", () => {
    expect(resolveVoiceOrbState("inactive", "idle")).toEqual({
      listen: 0,
      think: 0,
      speak: 0,
    });
    expect(resolveVoiceOrbState("starting", "idle")).toEqual({
      listen: 0,
      think: 1,
      speak: 0,
    });
    expect(resolveVoiceOrbState("active", "listening")).toEqual({
      listen: 1,
      think: 0,
      speak: 0,
    });
    expect(resolveVoiceOrbState("active", "standby")).toEqual({
      listen: 0.15,
      think: 0,
      speak: 0,
    });
    expect(resolveVoiceOrbState("active", "thinking")).toEqual({
      listen: 0.65,
      think: 1,
      speak: 0,
    });
    expect(resolveVoiceOrbState("active", "speaking")).toEqual({
      listen: 0.2,
      think: 0,
      speak: 1,
    });
  });
});

describe("shared voice orb presentation", () => {
  test("owns one border and shadow treatment for every renderer", async () => {
    const sharedSource = await readFile(
      new URL("../../../packages/ui/src/voice-orb.ts", import.meta.url),
      "utf8",
    );
    const sharedCss = await readFile(
      new URL("../../../packages/ui/src/voice-orb.css", import.meta.url),
      "utf8",
    );
    const bubbleCss = await readFile(new URL("./bubble-app.css", import.meta.url), "utf8");
    const ambientCss = await readFile(new URL("./ambient-app.css", import.meta.url), "utf8");

    expect(sharedCss).toContain(".voice-orb__effect");
    expect(sharedCss).not.toContain("drop-shadow");
    expect(bubbleCss).not.toContain("filter: drop-shadow");
    expect(ambientCss).toMatch(/#orb-host\s*\{[^}]*filter:\s*none;/s);
    expect(sharedSource).toMatch(
      /else if \(this\.frame === null && this\.frameTimer === null\) \{\s*const nowMs = performance\.now\(\);\s*this\.render\(this\.elapsed, 0\.016\);/s,
    );
    expect(sharedSource).toMatch(
      /this\.updateGeometry\(time\);\s*if \(!this\.gl \|\| !this\.pipeline\) \{\s*this\.renderEffect\(\);\s*this\.renderFallback\(\);\s*return;\s*\}/s,
    );
    expect(sharedSource).toMatch(
      /private renderFallback\(\) \{[\s\S]*const \{ x, y, radius \} = this\.geometry;[\s\S]*context\.arc\(x, y, radius,/,
    );
    expect(sharedSource).not.toContain("* 0.29");
  });
});
