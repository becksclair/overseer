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
  expect(source).toContain("OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV");
  expect(source).toContain("qemu-wav-registered-at-boot");
  expect(source).toContain("overseerAndroidStartupAcceptance");
  expect(source).toContain("taskEvents");
  expect(source).toContain("Acceptance task event projection is not exactly-once");
  expect(source).toContain('count("TaskApprovalRequired") === 1');
  expect(source).toContain('count("TaskFailed") === 0');
  expect(source).toContain('count("TaskCancelled") === 0');
  expect(source).toContain("boundaryTimings");
  const uiReady = source.indexOf('stages.push("android-ui-ready")');
  const click = source.indexOf("voiceToggle.click()");
  const connected = source.indexOf('stages.push("openai-connected")');
  expect(uiReady).toBeGreaterThan(-1);
  expect(source).toContain('document.querySelector("#voice")?.hidden === false');
  expect(source).toContain('document.querySelector("#enrollment")?.hidden === true');
  expect(source).toContain('!document.querySelector("#voice-toggle").disabled');
  expect(uiReady).toBeLessThan(click);
  expect(click).toBeLessThan(connected);
  expect(source).not.toContain("grpc");
  expect(source).not.toContain("emulator-grpc-audio.py");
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
  expect(source.indexOf("await writeFile(input", guarded)).toBeGreaterThan(guarded);
  expect(source).toContain('QEMU_AUDIO_DRV: "wav"');
  expect(source).toContain("QEMU_WAV_PATH");
  expect(source).toContain("OVERSEER_ANDROID_ACCEPTANCE_EMULATOR_WAV: input");
  expect(source.indexOf("await emulatorSerials()", guarded)).toBeGreaterThan(guarded);
  expect(source.indexOf("virtualDevice = Bun.spawn", guarded)).toBeGreaterThan(guarded);
  expect(source.indexOf("await rm(temporary", guarded)).toBeGreaterThan(guarded);
});
