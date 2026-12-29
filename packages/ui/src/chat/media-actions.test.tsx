import { expect, test } from "bun:test";
import {
  elementTree,
  findElements,
  mountComponent,
  settle,
  type RenderedElement,
} from "../component-fixture.ts";
import { useMediaActions } from "./media-actions.tsx";
import { mediaFileName } from "./media-file-name.ts";
import type { MediaAction, OpenMedia } from "./model.ts";

const first: OpenMedia = { kind: "image", url: "https://example.org/a.png", title: "First" };
const second: OpenMedia = { kind: "image", url: "https://example.org/b.png", title: "Second" };

function viewer(run: MediaAction["run"]) {
  const options = {
    mediaActions: (): MediaAction[] => [
      { label: "Save", icon: "save", run },
      { label: "Share", icon: "share", run: async () => undefined },
    ],
  };
  function Actions({ media }: { media?: OpenMedia }) {
    const { buttons, note } = useMediaActions(media, options);
    return (
      <>
        {buttons}
        {note}
      </>
    );
  }
  const mounted = mountComponent<{ media?: OpenMedia }>(Actions, { media: first });
  // The fixture renders again only when it is asked to.
  const now = () => {
    mounted.setProps({});
    return mounted.tree();
  };
  const button = (label: string): RenderedElement =>
    [...elementTree(now())].find(({ props }) => props["aria-label"] === label)!;
  const note = () => findElements(now(), "chat-media-note")[0];
  return { ...mounted, button, note };
}

test("save and share act on the picture that is shown now", async () => {
  const saved: string[] = [];
  const view = viewer(async ({ url }) => {
    saved.push(url);
    return "Saved";
  });
  view.button("Save").props.onClick();
  await settle();
  view.setProps({ media: second });
  view.button("Save").props.onClick();
  await settle();
  expect(saved).toEqual([first.url, second.url]);
  expect(view.button("Share").props.title).toBe("Share");
});

test("success is said only once the file is written", async () => {
  const written = Promise.withResolvers<string>();
  const view = viewer(() => written.promise);
  view.button("Save").props.onClick();
  await settle();
  expect(view.note()!.props.children).toBeUndefined();
  expect(view.button("Save").props["aria-disabled"]).toBe(true);
  written.resolve("Saved to the gallery");
  await settle();
  expect(view.note()!.props).toMatchObject({ role: "status", children: "Saved to the gallery" });
  expect(view.button("Save").props["aria-disabled"]).toBe(false);
});

test("a failure is said plainly, also after the picture was closed, and can be tried again", async () => {
  const written = Promise.withResolvers<string>();
  const view = viewer(() => written.promise);
  view.button("Save").props.onClick();
  view.setProps({ media: undefined });
  written.reject(new Error("Not saved. Check the connection."));
  await settle();
  expect(view.note()!.props).toMatchObject({
    "data-failed": true,
    children: "First: Not saved. Check the connection.",
  });
  view.setProps({ media: first });
  expect(view.button("Save").props["aria-disabled"]).toBe(false);
});

test("each picture keeps how its own save went", async () => {
  const written = new Map([first, second].map(({ url }) => [url, Promise.withResolvers<string>()]));
  const view = viewer(({ url }) => written.get(url)!.promise);
  view.button("Save").props.onClick();
  await settle();

  view.setProps({ media: second });
  expect(view.button("Save").props).toMatchObject({ "aria-disabled": false, "aria-busy": false });
  view.button("Save").props.onClick();
  await settle();
  written.get(first.url)!.reject(new Error("Not saved."));
  await settle();
  expect(view.button("Save").props["aria-busy"]).toBe(true);
  expect(view.note()!.props.children).toBeUndefined();
  written.get(second.url)!.resolve("Saved to the gallery");
  await settle();
  expect(view.note()!.props.children).toBe("Saved to the gallery");

  view.setProps({ media: first });
  expect(view.note()!.props).toMatchObject({ "data-failed": true, children: "Not saved." });
  view.setProps({ media: undefined });
  expect(view.note()!.props.children).toBe("First: Not saved.");
});

test("a title becomes a file name that fits the type", () => {
  expect(mediaFileName("Florence at dusk", "image/png")).toBe("Florence at dusk.png");
  expect(mediaFileName("photo.JPEG", "image/jpeg")).toBe("photo.JPEG");
  expect(mediaFileName("v1.2", "image/webp")).toBe("v1.2.webp");
  expect(mediaFileName("../a/b", "image/png")).toBe(".._a_b.png");
  expect(mediaFileName("", "video/mp4")).toBe("Overseer.mp4");
  expect(mediaFileName("notes.txt")).toBe("notes.txt");
  const long = mediaFileName("é".repeat(300), "image/png");
  expect(new TextEncoder().encode(long).length).toBeLessThanOrEqual(240);
  expect(long).toEndWith(".png");
});
