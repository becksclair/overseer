import { describe, expect, test } from "bun:test";

const html = await Bun.file(new URL("../index.html", import.meta.url)).text();
const content = html.match(
  /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"\s*\/>/,
)?.[1];

function directives(value: string) {
  const entries = value.split(";").map((directive) => {
    const [name, ...sources] = directive.trim().split(/\s+/);
    return [name, sources] as const;
  });
  expect(new Set(entries.map(([name]) => name)).size).toBe(entries.length);
  return Object.fromEntries(entries);
}

describe("Android renderer CSP", () => {
  test("restricts scripts and allows only the direct Gemini WebSocket", () => {
    expect(content).toBeDefined();
    const policy = directives(content!);
    expect(policy["default-src"]).toEqual(["'self'"]);
    expect(policy["script-src"]).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(policy["script-src"]).not.toContain("'unsafe-eval'");
    expect(policy["script-src"]).not.toContain("'unsafe-inline'");
    expect(policy["connect-src"]).toEqual([
      "'self'",
      "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained",
    ]);
    expect(policy["frame-src"]).toEqual([
      "https://overseer-assets.invalid",
      "overseer-asset://chat",
    ]);
    expect(content).not.toContain("*");
  });

  test("disables object embedding and inline base URL changes", () => {
    const policy = directives(content!);
    expect(policy["object-src"]).toEqual(["'none'"]);
    expect(policy["base-uri"]).toEqual(["'none'"]);
  });
});

describe("iPad chat artifacts", () => {
  const view = Bun.file(new URL("../ios/App/App/OverseerViewController.swift", import.meta.url));

  test("only the top-level app can forward messages to Capacitor", async () => {
    const source = await view.text();
    expect(source).toContain('removeScriptMessageHandler(forName: "bridge")');
    expect(source).toContain("message.frameInfo.isMainFrame");
    expect(source).toContain("message.frameInfo.request.url");
  });

  test("preserves the daemon's HTML sandbox on the asset scheme", async () => {
    const source = await view.text();
    expect(source).toContain("HTTPURLResponse(");
    expect(source).toContain('value(forHTTPHeaderField: "Content-Security-Policy")');
    expect(source).toContain('headers["Content-Security-Policy"]');
  });
});
