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
      expect([...theme.matchAll(/--t3-screen: (#[\da-f]{6});/g)].map(([, value]) => value)).toEqual(
        [light!.toLowerCase(), dark!.toLowerCase()],
      );
    } else {
      expect(theme).toContain(`${name}: light-dark(${light}, ${dark});`.toLowerCase());
    }
    expect(theme).toContain(`${name}: ${analysis};`.toLowerCase());
  }
});
