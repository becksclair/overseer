import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const desktopRoot = join(import.meta.dir, "..");
const androidRoot = join(import.meta.dir, "../../android");

describe("Voice settings UI", () => {
  test("labels the effort setting Operator effort and removes the driver selector", () => {
    const html = readFileSync(join(desktopRoot, "renderer.html"), "utf8");
    const androidMain = readFileSync(join(androidRoot, "src/main.ts"), "utf8");

    expect(html).toMatch(/>Operator effort <span class="api-term">operator\.options<\/span\s*>/);
    expect(html).not.toContain("Reasoning effort");
    expect(html).not.toContain("operator-driver-form");
    expect(html).not.toContain("Operator driver");
    expect(html).not.toContain("settings-driver");

    expect(androidMain).toContain('labelled("Operator effort", effort)');
    expect(androidMain).toContain("capabilities.brain");
  });

  test("does not expose internal default-settings revision numbers in the desktop header", () => {
    const source = readFileSync(join(desktopRoot, "src/desktop-app.ts"), "utf8");

    expect(source).not.toContain("`Revision ${defaultsRevision}`");
    expect(source).not.toContain("Saved · revision");
    expect(source).toContain("capabilities.brain");
    expect(source).not.toContain("operatorDriverForm");
  });
});
