import { expect, test } from "bun:test";

test("Android OpenAI coding acceptance reuses bounded fixture and disposable authority", async () => {
  const source = await Bun.file(
    new URL("./android-openai-coding-acceptance.ts", import.meta.url),
  ).text();
  expect(source).toContain("prepareDesktopCodingAcceptance");
  expect(source).toContain("startDisposableAndroidAcceptanceDaemon");
  expect(source).toContain("seedAndroidAcceptanceEnrollment");
  expect(source).toContain('provider.value = "openai"');
  expect(source).toContain("requestLateOutcome()");
  expect(source).toContain('event === "input_audio_buffer.speech_stopped"');
  expect(source).toContain("acknowledgementAudioNonEmpty");
  expect(source).toContain("internalArchitectureLeaked");
  expect(source).toContain("terminalResultSpoken");
  expect(source).toContain("mediaStages");
  expect(source).toContain("mediaStats");
  expect(source).toContain("grpc-microphone-registered-before-webview");
  expect(source).toContain("must be configured together");
  expect(source).not.toContain('emulator-grpc-audio.py", emulatorGrpc]');
  expect(
    source.indexOf("await startEmulatorAudioInjector()", source.indexOf("try {")),
  ).toBeLessThan(source.indexOf("await foreground()"));
  expect(source).not.toContain("grpc-microphone-registered-after-peer");
  expect(source).toContain('querySelector("#voice-toggle")');
  expect(source).not.toContain('querySelector("#end")');
  expect(source).not.toContain('querySelector("#orb")');
  expect(source).toContain("fixture.cleanup");
  expect(source).not.toContain("gemini");
});

test("Android OpenAI emulator setup is inside its cleanup fence", async () => {
  const source = await Bun.file(
    new URL("./android-openai-coding-emulator-acceptance.ts", import.meta.url),
  ).text();
  const guarded = source.indexOf("try {");
  expect(guarded).toBeGreaterThan(source.indexOf("const temporary = await mkdtemp"));
  expect(source.indexOf("await emulatorSerials()", guarded)).toBeGreaterThan(guarded);
  expect(source.indexOf("virtualDevice = Bun.spawn", guarded)).toBeGreaterThan(guarded);
  expect(source.indexOf('"-grpc-use-token"', guarded)).toBeGreaterThan(guarded);
  expect(source.indexOf("await emulatorGrpcToken", guarded)).toBeGreaterThan(guarded);
  expect(source.indexOf("await rm(temporary", guarded)).toBeGreaterThan(guarded);
});
