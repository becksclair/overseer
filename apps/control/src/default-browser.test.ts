import { expect, test } from "bun:test";
import { defaultBrowser, macBrowser } from "./default-browser.ts";
import { skyDesktop } from "./sky-desktop.ts";
import type { SkyNative } from "./sky-desktop-native.ts";

test("a Mac opens links in the browser chosen there, and in Safari without a choice", () => {
  const mail = { LSHandlerURLScheme: "mailto", LSHandlerRoleAll: "com.example.mail" };
  const chosen = {
    LSHandlerURLScheme: "https",
    LSHandlerRoleAll: "com.example.browser",
    LSHandlerPreferredVersions: { LSHandlerRoleAll: "-" },
  };
  const file = { LSHandlerContentType: "public.html", LSHandlerRoleViewer: "com.example.editor" };
  expect(macBrowser(JSON.stringify([mail, file, chosen]))).toBe("com.example.browser");
  expect(macBrowser(JSON.stringify([mail, file]))).toBe("com.apple.Safari");
});

test("another choice counts once it was read, and a failed look keeps the last one", async () => {
  const looks: ReturnType<typeof Promise.withResolvers<string>>[] = [];
  const browser = defaultBrowser(() => {
    looks.push(Promise.withResolvers<string>());
    return looks.at(-1)!.promise;
  });
  expect(browser()).toBeUndefined();

  looks[1]!.resolve("first-browser");
  await looks[1]!.promise;
  expect(browser()).toBe("first-browser");

  looks[2]!.reject(new Error("No answer"));
  await looks[2]!.promise.catch(() => {});
  expect(browser()).toBe("first-browser");

  looks[3]!.resolve("second-browser");
  await looks[3]!.promise;
  expect(browser()).toBe("second-browser");
});

function listing(browser?: string) {
  const desktop = skyDesktop({} as SkyNative, { browser });
  const tool = desktop.tools.find(({ name }) => name === "desktop_list_windows")!;
  desktop.dispose();
  return tool.description;
}

test("whoever lists the windows learns which browser is the default", () => {
  expect(listing("example-browser-nightly")).toContain("example-browser-nightly");
  expect(listing()).not.toContain("default browser");
});
