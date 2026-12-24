import { expect, test } from "bun:test";

test("Android native bridge admits only outbound control messages", async () => {
  const source = await Bun.file(
    new URL(
      "../android/app/src/main/java/com/heliasar/overseer/SecureCredentialPlugin.java",
      import.meta.url,
    ),
  ).text();
  const commandTypes = source.match(/COMMAND_TYPES = Set\.of\(([\s\S]*?)\n\s*\);/)?.[1];
  expect(commandTypes).toBeDefined();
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
  expect(commandTypes).toContain('"approval.file.request"');
  expect(commandTypes).not.toContain('"btw.result"');
  expect(commandTypes).not.toContain('"btw.error"');
  expect(commandTypes).not.toContain('"analysis-mode.result"');
  expect(commandTypes).not.toContain('"analysis-mode.companion"');
  expect(commandTypes).not.toContain('"analysis-mode.select.result"');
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
  expect(iosCommands).toContain('"approval.file.request"');
  expect(iosCommands).toContain('"client.live_video.stats"');
  expect(iosCommands).not.toContain('"btw.result"');
  expect(iosCommands).not.toContain('"analysis-mode.result"');
  expect(iosCommands).not.toContain('"analysis-mode.companion"');
  expect(iosCommands).not.toContain('"analysis-mode.select.result"');
});
