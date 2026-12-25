// Shows the view of objectives with invented work, in light and dark, on a desktop and a phone, and
// checks that nothing is cut off. The pictures go to dist/objectives-view.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";

const output = resolve("dist/objectives-view");
await mkdir(output, { recursive: true });
const { outputs } = await Bun.build({
  entrypoints: [resolve("packages/ui/src/objectives-panel-page.tsx")],
  target: "browser",
  define: { "process.env.NODE_ENV": '"production"' },
});
const file = async (extension: string) =>
  (await outputs.find(({ path }) => path.endsWith(extension))?.text()) ?? "";
const [script, style] = await Promise.all([file(".js"), file(".css")]);
const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Objectives</title>
<meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/page.css">
<main></main><script type="module" src="/page.js"></script></html>`;

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH });
try {
  for (const colorScheme of ["light", "dark"] as const)
    for (const [device, viewport] of [
      ["desktop", { width: 1100, height: 800 }],
      ["android", { width: 390, height: 844 }],
    ] as const) {
      const context = await browser.newContext({
        colorScheme,
        viewport,
        deviceScaleFactor: 2,
        hasTouch: device === "android",
        locale: "en-GB",
        timezoneId: "Europe/Berlin",
      });
      await context.route("**/*", (route) => {
        const { pathname } = new URL(route.request().url());
        const [contentType, body] =
          pathname === "/page.js"
            ? ["text/javascript", script]
            : pathname === "/page.css"
              ? ["text/css", style]
              : ["text/html", html];
        return route.fulfill({ contentType, body });
      });
      const page = await context.newPage();
      for (const view of ["list", "detail"]) {
        await page.goto(`https://objectives.invalid/${view}#${view}`);
        await page
          .locator(view === "list" ? ".objectives__row" : ".objectives__detail")
          .first()
          .waitFor();
        const small = await page.evaluate(() => ({
          wide: [...document.querySelectorAll("body *")]
            .filter((element) => element.getBoundingClientRect().right > innerWidth)
            .map((element) => element.outerHTML.slice(0, 120)),
          targets: [...document.querySelectorAll(".objectives button")]
            .filter((button) => button.getBoundingClientRect().height < 44)
            .map((button) => button.textContent),
        }));
        assert.deepEqual(small, { wide: [], targets: [] }, `${view}, ${device}, ${colorScheme}`);
        await page.screenshot({
          path: join(output, `${view}-${device}-${colorScheme}.png`),
          fullPage: true,
        });
      }
      await context.close();
    }
} finally {
  await browser.close();
}
console.log(`Saved the views in ${output}`);
