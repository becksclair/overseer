import { describe, expect, test } from "bun:test";
import {
  developmentRendererPage,
  developmentWebSocketSource,
  permitsDevelopmentNavigation,
} from "./development-renderer-url";

describe("desktop development renderer URL", () => {
  test("is absent for production-style file loading", () => {
    expect(developmentRendererPage("renderer.html", "")).toBeUndefined();
  });

  test("resolves both renderer pages against a loopback server", () => {
    expect(developmentRendererPage("renderer.html", "http://127.0.0.1:5173")).toBe(
      "http://127.0.0.1:5173/renderer.html",
    );
    expect(developmentRendererPage("bubble.html", "http://localhost:5173/base/")).toBe(
      "http://localhost:5173/base/bubble.html",
    );
  });

  test("rejects non-loopback or encrypted development origins", () => {
    expect(() => developmentRendererPage("renderer.html", "https://127.0.0.1:5173")).toThrow(
      "loopback HTTP URL",
    );
    expect(() => developmentRendererPage("renderer.html", "http://dev.example:5173")).toThrow(
      "loopback HTTP URL",
    );
  });

  test("allows reloads only within the selected development origin", () => {
    const page = "http://127.0.0.1:5173/renderer.html";
    expect(permitsDevelopmentNavigation("http://127.0.0.1:5173/renderer.html?t=2", page)).toBe(
      true,
    );
    expect(permitsDevelopmentNavigation("http://127.0.0.1:5174/renderer.html", page)).toBe(false);
    expect(permitsDevelopmentNavigation("https://example.com", page)).toBe(false);
    expect(permitsDevelopmentNavigation("not a URL", page)).toBe(false);
  });

  test("permits HMR on the selected loopback origin", () => {
    expect(developmentWebSocketSource("http://127.0.0.1:5173")).toBe("ws://127.0.0.1:5173");
    expect(developmentWebSocketSource("http://localhost:4568")).toBe("ws://localhost:4568");
    expect(developmentWebSocketSource("http://[::1]:4569")).toBe("ws://[::1]:4569");
  });
});
