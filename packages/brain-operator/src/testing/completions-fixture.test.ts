import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { startCompletionsFixture } from "./completions-fixture.ts";

test.each(["an answer", "a refusal"])("while the fixture holds, %s waits too", async (kind) => {
  const fixture = startCompletionsFixture();
  try {
    if (kind === "a refusal") fixture.inspect(() => new Response("Broken", { status: 400 }));
    const release = fixture.hold();
    const order: string[] = [];
    const answered = fetch(`${fixture.baseUrl}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ messages: [] }),
    }).then(() => order.push("answered"));
    await until(() => fixture.requests.length === 1);
    // It may only show that nothing comes.
    await Bun.sleep(20);
    order.push("released");
    release();
    await answered;
    expect(order).toEqual(["released", "answered"]);
  } finally {
    fixture.stop();
  }
});
