import { describe, expect, test } from "bun:test";

const read = (path: string) => Bun.file(new URL(path, import.meta.url)).text();
const native = "../android/app/src/main/java/com/heliasar/overseer/";

describe("reading aloud", () => {
  test("a call ends it on both apps, and it is not offered during one", async () => {
    const android = await read("./main.ts");
    const phases = android.slice(android.indexOf("function onVoicePhaseChanged()"));
    expect(phases.slice(0, phases.indexOf("\n}"))).toContain("chatTimeline.stopReading()");
    const desktop = await read("../../desktop/src/desktop-app.ts");
    const start = desktop.slice(desktop.indexOf("async function startSession()"));
    expect(start.slice(0, start.indexOf("\n}"))).toContain("chatTimeline.stopReading()");
    for (const app of [android, desktop])
      expect(app).toContain("cardTexts(ownCards.language()).chat.blocked");
    // The microphone is let go a moment after the call has ended.
    expect(desktop).toMatch(
      /blocked: \(\) =>\s+running \|\| microphone \? cardTexts\(ownCards\.language\(\)\)\.chat\.blocked/,
    );
  });

  test("any call on this phone keeps it from being read, and a stop still arrives", async () => {
    const plugin = await read(`${native}SecureCredentialPlugin.java`);
    const method = plugin.slice(plugin.indexOf("public void readAloud(PluginCall call)"));
    expect(method.slice(0, method.indexOf("\n    }"))).toContain(
      'if (!Boolean.TRUE.equals(call.getBoolean("stop")) && isInCall()) throw new IllegalStateException("IN_CALL")',
    );
    expect(plugin).toContain("REMINDER_EXPIRED|IN_CALL");
    expect(await read("./main.ts")).toContain('if (code === "IN_CALL")');
  });

  test("each app waits longer than the daemon does for something to be said", async () => {
    const desktop = await read("../../desktop/src/main-runtime.ts");
    const handler = desktop.slice(desktop.indexOf('ipcMain.handle("read-aloud"'));
    const body = handler.slice(0, handler.indexOf("\n});"));
    expect(body).toContain("readAloudRequestSchema.safeParse(options)");
    expect(body).toContain('controlHttpRequest("/v1/read-aloud"');
    expect(body).toContain("AbortSignal.timeout(40_000)");

    const plugin = await read(`${native}SecureCredentialPlugin.java`);
    expect(plugin).toContain(
      ".readTimeout(30, TimeUnit.SECONDS).callTimeout(40, TimeUnit.SECONDS)",
    );
    const method = plugin.slice(plugin.indexOf("public void readAloud(PluginCall call)"));
    expect(method.slice(0, method.indexOf("\n    }"))).toContain(
      'executeRequest(Clients.READ_ALOUD, device, "/v1/read-aloud", "POST"',
    );
    // It goes on with the screen locked, unlike a call.
    expect(method.slice(0, method.indexOf("\n    }"))).not.toContain("foreground");
  });

  test("Back on Android closes what is open in the page", async () => {
    expect(await read(`${native}MainActivity.java`)).toContain(
      'bridge.triggerWindowJSEvent("overseer-back")',
    );
    expect(await read(`${native}SecureCredentialPlugin.java`)).toContain(
      "public void takeBack(PluginCall call)",
    );
  });
});
