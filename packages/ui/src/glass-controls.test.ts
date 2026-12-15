import { expect, test } from "bun:test";
import { GLASS_CSS } from "@overseer/liquid-glass";

test("the desktop renderer permits the exact glass stylesheet", async () => {
  const html = await Bun.file(
    new URL("../../../apps/desktop/renderer.html", import.meta.url),
  ).text();
  const hash = new Bun.CryptoHasher("sha256").update(GLASS_CSS).digest("base64");
  expect(html).toContain(`style-src 'self' 'sha256-${hash}';`);
});
