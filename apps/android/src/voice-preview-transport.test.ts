import { describe, expect, test } from "bun:test";

const read = (path: string) => Bun.file(new URL(path, import.meta.url)).text();
const native = "../android/app/src/main/java/com/heliasar/overseer/";

describe("voice preview transport", () => {
  test("each app registers its native request once", async () => {
    for (const path of ["./main.ts", "../../desktop/src/desktop-app.ts"]) {
      expect((await read(path)).split("configureVoicePreview(").length).toBe(2);
    }
  });

  test("desktop posts the validated request with a bounded wait", async () => {
    const source = await read("../../desktop/src/main-runtime.ts");
    const handler = source.slice(source.indexOf('ipcMain.handle("settings-voice-preview"'));
    const body = handler.slice(0, handler.indexOf("\n});"));
    expect(body).toContain("voicePreviewRequestSchema.safeParse(options)");
    expect(body).toContain('controlHttpRequest("/v1/settings/voice-preview"');
    expect(body).toContain("body: JSON.stringify(request.data)");
    expect(body).toContain("AbortSignal.timeout(20_000)");
  });

  test("Android posts off the signaling thread without retrying", async () => {
    const source = await read(`${native}SecureCredentialPlugin.java`);
    expect(source).toContain("runHttp(call, previewIo,");
    expect(source).toContain(
      'executeRequest(Clients.PREVIEW, config(), "/v1/settings/voice-preview", "POST", body, null)',
    );
    expect(source).toContain("PREVIEW = REQUEST.newBuilder()");
    expect(source).toContain(
      "REQUEST = new OkHttpClient.Builder().retryOnConnectionFailure(false)",
    );
  });

  test("iOS exposes the method and posts the same path", async () => {
    const plugin = await read("../ios/App/App/OverseerViewController.swift");
    expect(plugin).toContain("@objc func previewVoice(_ call: CAPPluginCall) { execute(call) }");
    expect(plugin).toContain('"patchDefaultSettings", "previewVoice",');
    const api = await read("../ios/App/App/DeviceAPI.swift");
    expect(api).toContain('path = "/v1/settings/voice-preview"');
    expect(api).toContain('if call.methodName == "previewVoice" { request.timeoutInterval = 20 }');
  });
});
