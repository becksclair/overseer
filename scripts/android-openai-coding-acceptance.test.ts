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
  expect(source).toContain("terminalResultSpoken");
  expect(source).toContain("fixture.cleanup");
  expect(source).not.toContain("gemini");
});

test("Android OpenAI emulator setup is inside its cleanup fence", async () => {
  const source = await Bun.file(
    new URL("./android-openai-coding-emulator-acceptance.ts", import.meta.url),
  ).text();
  const guarded = source.indexOf("try {");
  expect(guarded).toBeGreaterThan(source.indexOf("const temporary = await mkdtemp"));
  expect(source.indexOf("await writeFile(input", guarded)).toBeGreaterThan(guarded);
  expect(source.indexOf("await emulatorSerials()", guarded)).toBeGreaterThan(guarded);
  expect(source.indexOf("virtualDevice = Bun.spawn", guarded)).toBeGreaterThan(guarded);
  expect(source.indexOf("await rm(temporary", guarded)).toBeGreaterThan(guarded);
});
