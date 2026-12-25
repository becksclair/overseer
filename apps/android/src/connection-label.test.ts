import { expect, test } from "bun:test";
import { connectionLabel } from "./connection-label.ts";

test("the header says what the chat says, whatever a look at the service found", () => {
  for (const isServiceUp of [true, false, undefined]) {
    expect(connectionLabel({ reach: "offline", isReady: false, isServiceUp })).toBe("Offline");
    expect(connectionLabel({ reach: "outdated", isReady: false, isServiceUp })).toBe(
      "Needs update",
    );
    expect(connectionLabel({ reach: "fine", isReady: true, isServiceUp })).toBe("Online");
  }
});

test("before the chat says anything the service decides", () => {
  const before = { reach: "fine", isReady: false } as const;
  expect(connectionLabel({ ...before, isServiceUp: undefined })).toBe("Checking…");
  expect(connectionLabel({ ...before, isServiceUp: true })).toBe("Online");
  expect(connectionLabel({ ...before, isServiceUp: false })).toBe("Offline");
  expect(connectionLabel({ ...before, session: "Reconnecting voice" })).toBe("Reconnecting voice");
});
