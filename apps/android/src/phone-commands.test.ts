import { expect, test } from "bun:test";
import { describePhoneCommands } from "./phone-commands.ts";

test("the settings say how far this phone is, and what is missing for its hardware", () => {
  const setup = describePhoneCommands({ state: "externalApps", api: false });
  expect(setup.title).toBe("Commands in Termux · one step left");
  expect(setup.help).not.toContain("Termux:API");
  expect(describePhoneCommands({ state: "ready", api: false }).help).toContain("Termux:API");
  expect(describePhoneCommands({ state: "ready", api: true }).help).not.toContain("Termux:API");
});
