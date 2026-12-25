import { expect, test } from "bun:test";
import { CONTROL_MESSAGES } from "./control-messages.ts";

const read = (path: string) => Bun.file(new URL(path, import.meta.url)).text();
const android = "../android/app/src/main/java/com/heliasar/overseer/SecureCredentialPlugin.java";

/** The quoted names between two marks of a source file. */
const namesIn = (source: string, list: RegExp) =>
  Array.from(source.match(list)![1]!.matchAll(/"([^"]+)"/gu), ([, name]) => name!).toSorted();

test.each([
  ["Android", android, /COMMAND_TYPES = Set\.of\(([\s\S]*?)\n\s*\);/u],
  ["iPadOS", "../ios/App/App/Control.swift", /let commands: Set<String> = \[([\s\S]*?)\]/u],
])("the %s bridge lets exactly the messages of the app pass", async (_, path, list) => {
  expect(namesIn(await read(path), list)).toEqual(CONTROL_MESSAGES.toSorted());
});

test("the app sends nothing past the list", async () => {
  const main = await read("./main.ts");
  expect(main.match(/Native\.sendControl\(/gu)).toHaveLength(1);
});

test("revoking tells the daemon, unless it does not know this device any more", async () => {
  const source = await read(android);
  expect(source).toContain(
    'clearEnrollment(config(), !Boolean.TRUE.equals(call.getBoolean("local")))',
  );
  expect(source).toContain('execute(device, "/v1/android/devices/self", "DELETE", null)');
});
