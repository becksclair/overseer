import { expect, test } from "bun:test";
import { connectorEventSubscriptionPath } from "./plugin-events-ipc.ts";

test("connectorEventSubscriptionPath accepts safe single-segment IDs and rejects traversal or invalid input", () => {
  expect(connectorEventSubscriptionPath("sub_123e4567-e89b.01")).toBe(
    "/v1/plugins/events/subscriptions/sub_123e4567-e89b.01",
  );
  expect(connectorEventSubscriptionPath("a".repeat(128))).toBe(
    `/v1/plugins/events/subscriptions/${"a".repeat(128)}`,
  );

  for (const invalid of [
    undefined,
    null,
    123,
    "",
    " ",
    ".",
    "..",
    "../events",
    "sub/other",
    "sub\\other",
    "sub?foo=1",
    "sub#frag",
    "sub with space",
    "sub\nline",
    "a".repeat(129),
  ]) {
    expect(connectorEventSubscriptionPath(invalid)).toBeUndefined();
  }
});
