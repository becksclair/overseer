import { expect, test } from "bun:test";

test("Android native bridge admits only outbound Gemini control messages", async () => {
  const source = await Bun.file(
    new URL(
      "../android/app/src/main/java/com/heliasar/overseer/SecureCredentialPlugin.java",
      import.meta.url,
    ),
  ).text();
  const commandTypes = source.match(/COMMAND_TYPES = Set\.of\(([\s\S]*?)\n\s*\);/)?.[1];
  expect(commandTypes).toBeDefined();
  expect(commandTypes).toContain('"gemini.transport.started"');
  expect(commandTypes).toContain('"gemini.transport.ended"');
  expect(commandTypes).toContain('"gemini.tool.call"');
  expect(commandTypes).toContain('"client.delivery.read"');
  expect(commandTypes).toContain('"client.delivery.ack"');
  expect(commandTypes).toContain('"client.late_outcome.retrieve"');
  expect(commandTypes).toContain('"client.live_video.stats"');
  expect(commandTypes).toContain('"DraftRespond"');
  expect(commandTypes).toContain('"DraftEdit"');
  expect(commandTypes).toContain('"analysis-mode.set"');
  expect(commandTypes).toContain('"analysis-mode.select"');
  expect(commandTypes).toContain('"phone_inbox.request"');
  expect(commandTypes).not.toContain('"phone_inbox.response"');
  expect(commandTypes).toContain('"analysis-mode.action"');
  expect(commandTypes).not.toContain('"analysis-mode.action.result"');
  expect(commandTypes).toContain('"btw.ask"');
  expect(commandTypes).toContain('"btw.cancel"');
  expect(commandTypes).not.toContain('"btw.result"');
  expect(commandTypes).not.toContain('"btw.error"');
  expect(commandTypes).not.toContain('"analysis-mode.result"');
  expect(commandTypes).not.toContain('"analysis-mode.companion"');
  expect(commandTypes).not.toContain('"analysis-mode.select.result"');
  expect(commandTypes).not.toContain('"gemini.tool.result"');
  expect(source).not.toContain('type.startsWith("gemini.")');
  expect(source).toContain("clearEnrollment(value, true)");
  expect(source).toContain(
    'if (revoke) execute(device, "/v1/android/devices/self", "DELETE", null)',
  );

  const iosSource = await Bun.file(new URL("../ios/App/App/Control.swift", import.meta.url)).text();
  const iosCommands = iosSource.match(
    /private static let commands: Set<String> = \[([\s\S]*?)\]/,
  )?.[1];
  expect(iosCommands).toBeDefined();
  expect(iosCommands).toContain('"analysis-mode.set"');
  expect(iosCommands).toContain('"analysis-mode.select"');
  expect(iosCommands).toContain('"analysis-mode.action"');
  expect(iosCommands).not.toContain('"analysis-mode.action.result"');
  expect(iosCommands).toContain('"btw.ask"');
  expect(iosCommands).toContain('"btw.cancel"');
  expect(iosCommands).toContain('"client.live_video.stats"');
  expect(iosCommands).not.toContain('"btw.result"');
  expect(iosCommands).not.toContain('"analysis-mode.result"');
  expect(iosCommands).not.toContain('"analysis-mode.companion"');
  expect(iosCommands).not.toContain('"analysis-mode.select.result"');
});

test("Android speech acceptance fixture stays debug-only, fixed, and fileless", async () => {
  const source = await Bun.file(
    new URL(
      "../android/app/src/main/java/com/heliasar/overseer/SecureCredentialPlugin.java",
      import.meta.url,
    ),
  ).text();
  const fixture = source.match(
    /public void speakGeminiAcceptanceFixture\(PluginCall call\) \{([\s\S]*?)\n    \}/,
  )?.[1];
  expect(fixture).toBeDefined();
  expect(fixture).toContain("!BuildConfig.DEBUG");
  expect(fixture).toContain("!foreground");
  expect(fixture).toContain('"turn-one"');
  expect(fixture).toContain('"turn-two"');
  expect(fixture).toContain("TextToSpeech.QUEUE_FLUSH");
  expect(fixture).not.toContain("synthesizeToFile");
  expect(fixture).not.toContain("File");
});
