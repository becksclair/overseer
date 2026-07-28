import { describe, expect, test } from "bun:test";
import css from "./desktop-app.css" with { type: "text" };

function themeTokens(source: string) {
  const tokens: Record<string, string> = {};
  for (const match of source.matchAll(/^\s*(--(?:color|shadow|radius)-[\w-]+):\s*([^;]+);/gm)) {
    const name = match[1];
    const value = match[2];
    if (name && value) tokens[name] = value.trim();
  }
  return tokens;
}

describe("desktop light theme", () => {
  test("keeps the semantic token contract stable", () => {
    expect(themeTokens(css)).toMatchSnapshot();
  });

  test("provides wide and compact settings layouts", () => {
    expect(css).toContain("@media (min-width: 900px)");
    expect(css).toContain("@media (max-width: 560px)");
    expect(css).toContain("grid-area: settings");
  });

  test("keeps keyboard focus indicators visible", () => {
    expect(css).toContain(":focus-visible");
    expect(css).toContain("outline: 3px solid var(--color-accent)");
    expect(css).not.toContain("outline: none");
  });
});
