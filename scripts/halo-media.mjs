// The picture that the owner opens in the chat, and what the device can do with it.
import assert from "node:assert/strict";
import { createFakeConversation } from "../packages/ui/src/chat/conversation-fixture.ts";
import { OWN } from "./halo-one-conversation.mjs";

const pictures = {
  "https://pictures.invalid/portrait.jpg": "packages/ui/src/media/kate.jpg",
  "https://pictures.invalid/tablet.png": "docs/design/halo/call-tablet.png",
};
const clip = "https://pictures.invalid/clip.mp4";

/** Runs in the page after the other stand-ins: a device that keeps what it is asked to do. */
export function installMedia() {
  const asked = (window.qaMedia = { asked: [] });
  const act =
    (name, said) =>
    async ({ url, title }) => {
      asked.asked.push({ name, url, title });
      await asked.waits;
      if (asked.refuses) throw new Error(asked.refuses);
      return said;
    };
  if (window.overseer) {
    const media = {
      hasShareMenu: false,
      save: act("save", "Saved to Downloads"),
      read: async (picture) => {
        await act("copy")(picture);
        // A picture of one pixel.
        const drawn = await new OffscreenCanvas(1, 1).getContext("2d").canvas.convertToBlob();
        return { bytes: await drawn.arrayBuffer(), mime: "image/png" };
      },
    };
    window.overseer = new Proxy(window.overseer, {
      get: (target, key) => (key === "media" ? media : target[key]),
    });
    return;
  }
  const bridge = window.Capacitor;
  const methods = ["save", "share"].map((name) => ({ name, rtype: "promise" }));
  bridge.PluginHeaders.push({ name: "ChatMedia", methods });
  const shared = bridge.nativePromise;
  bridge.nativePromise = (plugin, method, options) =>
    plugin === "ChatMedia"
      ? act(method, { gallery: true })(options)
      : shared(plugin, method, options);
}

export const proveMedia =
  (second, said) =>
  async (page, { served, theme, picture, name }) => {
    for (const [url, path] of Object.entries(pictures))
      await page.route(url, (route) => route.fulfill({ path }));
    // It stays loading, so the player and its buttons stay.
    await page.route(clip, () => {});
    await page.addInitScript(installMedia);
    const daemon = createFakeConversation({ leg: { sessionId: OWN } });
    const [portrait, tablet] = Object.keys(pictures);
    const drawing = "```mermaid\nflowchart LR\n  A[Ferry] --> B[Islay]\n```";
    const text = `Two pictures:\n\n![Portrait](${portrait})\n\n![Tablet](${tablet})\n\n${drawing}\n\n![Clip](${clip})`;
    daemon.ask(OWN, "Show me both", text);
    served.serve(daemon);
    await page.reload();

    const viewer = page.getByRole("dialog");
    const button = (label) => viewer.getByRole("button", { name: label, exact: true });
    const note = viewer.getByRole("status");
    const asked = () => page.evaluate(() => window.qaMedia.asked);
    const opens = page.getByRole("button", { name: "Expand Portrait" });
    // The gallery has the pictures that are there when it opens, and a drawing takes a moment.
    await page.getByRole("button", { name: "Expand Mermaid diagram" }).waitFor();
    await opens.click();
    // The message behind it hears nothing of a press on the picture.
    await viewer.locator(".chat-viewer-image").click({ button: "right" });
    await button("Save").click();
    await note.filter({ hasText: said }).waitFor();
    await button("Next image").click();
    await button(second).click();
    await page.waitForFunction(() => window.qaMedia.asked.length === 2);
    assert.deepEqual(
      (await asked()).map((media) => [media.name, media.url, media.title]),
      [
        ["save", portrait, "Portrait"],
        [second.split(" ")[0].toLowerCase(), tablet, "Tablet"],
      ],
    );

    assert.equal(await page.locator(".chat-menu").count(), 0);

    // Each picture has its own save, and only that one says how it went.
    const refusal = "Not saved. Check the connection and the free space, then try again.";
    await button("Previous image").click();
    await page.evaluate(() => {
      window.qaMedia.waits = new Promise((done) => (window.qaMedia.finish = done));
    });
    await button("Save").click();
    await button("Next image").click();
    assert.equal(await button("Save").getAttribute("aria-disabled"), "false");
    await page.evaluate((message) => {
      window.qaMedia.refuses = message;
      window.qaMedia.waits = undefined;
      window.qaMedia.finish();
    }, refusal);
    await button("Previous image").click();
    await note.filter({ hasText: refusal }).waitFor();
    await button("Next image").click();
    assert.equal(await note.filter({ hasText: refusal }).count(), 0);
    await page.evaluate(() => (window.qaMedia.refuses = undefined));

    // No gallery shows SVG, and the other side cannot read an address of this page.
    await button("Next image").click();
    const drawn = [];
    for (const appearance of ["light", "dark"]) {
      await theme(appearance);
      const before = (await asked()).length;
      await button("Save").click();
      await page.waitForFunction((count) => window.qaMedia.asked.length > count, before);
      await note.filter({ hasText: said }).waitFor();
      drawn.push((await asked()).at(-1).url);
    }
    for (const url of drawn) assert.match(url, /^data:image\/png;base64,.{500}/);
    assert.notEqual(drawn[0], drawn[1], "A saved drawing has the colors of the app");
    await button("Next image").click();

    for (const appearance of ["light", "dark"]) {
      await theme(appearance);
      await page.evaluate(() => (window.qaMedia.refuses = undefined));
      await button("Save").click();
      await note.filter({ hasText: said }).waitFor();
      await picture(`media-${name}-${appearance}`);
      await page.evaluate((message) => (window.qaMedia.refuses = message), refusal);
      await button("Save").click();
      await note.filter({ hasText: refusal }).waitFor();
      await picture(`media-${name}-${appearance}-failed`);
    }
    await button("Close preview").click();
    assert.ok(await opens.evaluate((opened) => opened === document.activeElement));

    // The address of a video on the web says nothing about its type, and no clipboard takes one.
    await page.evaluate(() => (window.qaMedia.refuses = undefined));
    const player = page.locator(".chat-player").filter({ hasText: "Clip" });
    const save = player.getByRole("button", { name: "Save", exact: true });
    if (await page.evaluate(() => matchMedia("(pointer: coarse)").matches)) {
      const { width, height } = await save.boundingBox();
      assert.ok(width >= 44 && height >= 44, `Save on a video is ${width} by ${height}`);
    }
    await save.click();
    await player.getByRole("status").filter({ hasText: said }).waitFor();
    const { name: did, url } = (await asked()).at(-1);
    assert.deepEqual([did, url], ["save", clip]);
    assert.equal(await player.getByRole("button", { name: /^Copy/ }).count(), 0);
  };
