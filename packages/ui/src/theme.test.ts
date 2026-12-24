import { expect, test } from "bun:test";
import theme from "./theme.css" with { type: "text" };

test("the documented Halo palettes stay in sync with both clients", async () => {
  const reference = await Bun.file(new URL("../../../docs/design/halo.md", import.meta.url)).text();
  const colors = [
    ...reference.matchAll(/\|\s*(#[\da-f]{6})\s*\|\s*(#[\da-f]{6})\s*\|\s*(#[\da-f]{6})\s*\|/gi),
  ];
  const roles = [
    "bg",
    "panel",
    "lift",
    "ink",
    "soft",
    "muted",
    "line",
    "edge",
    "accent",
    "on",
    "mist",
    "blue",
    "amber",
    "red",
  ];
  expect(colors).toHaveLength(roles.length);
  for (const [index, [, dark, light, analysis]] of colors.entries()) {
    const name = `--halo-${roles[index]}`;
    if (name === "--halo-bg") {
      expect(theme).toContain("--halo-bg: var(--t3-screen);");
      expect(theme).toContain(`--t3-screen: light-dark(${light}, ${dark});`.toLowerCase());
    } else {
      expect(theme).toContain(`${name}: light-dark(${light}, ${dark});`.toLowerCase());
    }
    expect(theme).toContain(`${name}: ${analysis};`.toLowerCase());
  }
});

test("only the root decides light or dark, so the header's choice reaches every surface", async () => {
  const root = new URL("../../../", import.meta.url).pathname;
  const sheets = new Bun.Glob("{packages/ui,apps/android,apps/desktop}/src/**/*.css");
  for await (const path of sheets.scan(root)) {
    if (path.endsWith("packages/ui/src/theme.css")) continue;
    const css = await Bun.file(root + path).text();
    expect(css, path).not.toContain("prefers-color-scheme");
    expect(css, path).not.toMatch(/color-scheme:\s*light/);
  }
  expect(theme).not.toContain("prefers-color-scheme");
  expect(theme).toMatch(/:root\[data-appearance="dark"\]\s*\{\s*color-scheme: dark;/);
  expect(theme).toMatch(/:root\[data-appearance="light"\]\s*\{\s*color-scheme: light;/);
});
