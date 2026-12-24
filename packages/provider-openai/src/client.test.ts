import { expect, test } from "bun:test";
import { liveErrorText } from "./client.ts";

const failure = (clientEventId?: string | null) => ({
  type: "error",
  error: {
    code: "context_injection_timeout",
    message: "An earlier context append is still awaiting delivery.",
    client_event_id: clientEventId,
  },
});

test("a call error is shown unless it answers something the daemon sent", () => {
  expect(liveErrorText(failure("overseer_thinking_14"))).toBeUndefined();
  for (const id of ["app_1", null, undefined])
    expect(liveErrorText(failure(id))).toBe(
      "An earlier context append is still awaiting delivery.",
    );
  expect(liveErrorText({ type: "error" })).toBe("The voice call reported an error");
});
