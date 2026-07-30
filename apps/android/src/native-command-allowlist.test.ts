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
  expect(commandTypes).not.toContain('"gemini.tool.result"');
  expect(source).not.toContain('type.startsWith("gemini.")');
});
