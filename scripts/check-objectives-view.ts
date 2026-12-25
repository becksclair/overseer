// Shows the view of objectives with invented work, in light and dark, on a desktop and a phone. It
// checks that nothing is cut off, and edits a step with the keyboard alone. The pictures go to
// dist/objectives-view, or to the folder that is given.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";
import { objectiveScenes, SHOWN_AT } from "../packages/ui/src/objectives-panel-fixture.ts";

const output = resolve(process.argv[2] ?? "dist/objectives-view");
await mkdir(output, { recursive: true });
const { outputs } = await Bun.build({
  entrypoints: [resolve("packages/ui/src/objectives-panel-page.tsx")],
  target: "browser",
  define: { "process.env.NODE_ENV": '"development"' },
});
const file = async (extension: string) =>
  (await outputs.find(({ path }) => path.endsWith(extension))?.text()) ?? "";
const [script, style] = await Promise.all([file(".js"), file(".css")]);
const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Objectives</title>
<meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/page.css">
<main></main><script type="module" src="/page.js"></script></html>`;

/** The menu of states gives the focus back a moment after it closes, so this waits. */
const checkFocus = (locator: Locator, why: string) =>
  locator
    .and(locator.page().locator(":focus"))
    .waitFor()
    .catch((cause) => assert.fail(`${why}. ${cause}`));

/** Changes, leaves and deletes a step without a pointer. */
async function editWithKeyboard(page: Page, shoot: (name: string) => Promise<void>) {
  const edit = page.getByRole("button", { name: "Edit step: Check for the refund" });
  const text = page.getByRole("textbox", { name: "Step", exact: true });
  await edit.focus();
  await page.keyboard.press("Enter");
  await checkFocus(text, "Editing starts in the text");
  await page.keyboard.type(" on Friday");
  await page.keyboard.press("Escape");
  await checkFocus(edit, "Escape returns to the step");
  assert.equal(await page.getByText("on Friday").count(), 0);

  await page.keyboard.press("Enter");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Look for the refund");
  await shoot("editing");
  await page.keyboard.press("Tab");
  const state = page.getByRole("combobox", { name: "State" });
  const blocked = page.getByRole("option", { name: "Blocked" });
  await checkFocus(state, "The state comes next");
  await page.keyboard.press("Enter");
  await blocked.waitFor();
  await page.keyboard.press("Escape");
  await checkFocus(state, "Escape only closes the menu");
  assert.equal(await text.inputValue(), "Look for the refund");
  await page.keyboard.press("Enter");
  await blocked.focus();
  await page.keyboard.press("Enter");
  await checkFocus(state, "The menu returns to the state");
  await page.keyboard.press("Tab");
  await checkFocus(page.getByRole("button", { name: "Save" }), "Then comes Save");
  await page.keyboard.press("Enter");
  await page.locator(".objectives__edit").waitFor({ state: "detached" });
  const saved = page.getByRole("button", { name: "Edit step: Look for the refund" });
  await checkFocus(saved, "Saving returns to the step");
  assert.equal(await page.locator('[data-status="blocked"]').count(), 1);

  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Delete step" }).focus();
  await page.keyboard.press("Enter");
  await page.locator(".objectives__edit").waitFor({ state: "detached" });
  await checkFocus(page.getByRole("heading", { name: "Steps" }), "Deleting returns to the heading");
  assert.equal(await page.locator(".objectives__step").count(), 2);
}

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH });

async function show(colorScheme: "light" | "dark", device: "desktop" | "phone") {
  const context = await browser.newContext({
    colorScheme,
    viewport: device === "desktop" ? { width: 1100, height: 800 } : { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: device === "phone",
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
  const errors: string[] = [];
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.clock.setFixedTime(SHOWN_AT);

  const shoot = async (name: string) => {
    const problems = await page.evaluate(() => ({
      wide: [...document.querySelectorAll("body *")]
        .filter((element) => element.getBoundingClientRect().right > innerWidth)
        .map((element) => element.outerHTML.slice(0, 120)),
      targets: [...document.querySelectorAll(".objectives :is(button, summary)")]
        .filter((target) => target.checkVisibility() && target.getBoundingClientRect().height < 44)
        .map((target) => target.textContent),
    }));
    assert.deepEqual(problems, { wide: [], targets: [] }, `${name}, ${device}, ${colorScheme}`);
    await page.screenshot({
      path: join(output, `${name}-${device}-${colorScheme}.png`),
      fullPage: true,
    });
  };
  const open = async (view: string) => {
    await page.goto(`https://objectives.invalid/${view}#${view}`);
    const shown = view === "list" ? ".objectives__row" : ".objectives__detail";
    await page.locator(shown).first().waitFor();
  };

  for (const view of ["list", ...Object.keys(objectiveScenes)]) {
    await open(view);
    await shoot(view);
  }
  await open("many-steps");
  for (const summary of await page.locator("summary").all()) {
    await summary.focus();
    await page.keyboard.press("Enter");
  }
  assert.equal(await page.locator("details:not([open])").count(), 0);
  await shoot("many-steps-unfolded");
  await open("waiting");
  await editWithKeyboard(page, shoot);
  assert.deepEqual(errors, []);
  await context.close();
}

try {
  await Promise.all(
    (["light", "dark"] as const).flatMap((theme) => [show(theme, "desktop"), show(theme, "phone")]),
  );
} finally {
  await browser.close();
}
console.log(`Saved the views in ${output}`);
