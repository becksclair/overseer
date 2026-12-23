import { expect, test } from "bun:test";
import { GLASS_CSS } from "@overseer/liquid-glass";

test("the desktop renderer permits the exact glass stylesheet", async () => {
  const html = await Bun.file(
    new URL("../../../apps/desktop/renderer.html", import.meta.url),
  ).text();
  const hash = new Bun.CryptoHasher("sha256").update(GLASS_CSS).digest("base64");
  const sources = html.match(/style-src ([^;]+);/)?.[1]?.split(" ");
  expect(sources).toContain(`'sha256-${hash}'`);
  expect(sources).toContain("'self'");
  expect(
    sources?.every((source) => source === "'self'" || /^'sha256-[a-zA-Z0-9+/]{43}='$/.test(source)),
  ).toBe(true);
});
