import { expect, test } from "bun:test";
import { arrival } from "@overseer/test-support";
import { startCodexSseFixture } from "./codex-sse-fixture.ts";

test("a late report from the last call leaves the next call's tool for it", async () => {
  const model = startCodexSseFixture();
  const turn = async (content: string, tools: string[]) => {
    const response = await fetch(`${model.baseUrl}/codex/responses`, {
      method: "POST",
      body: JSON.stringify({
        input: [{ role: "user", content }],
        tools: tools.map((name) => ({ name })),
      }),
    });
    return response.text();
  };
  try {
    const requested = model.callNext("list_reminders");
    const report = await turn("Summarize the previous call.", []);
    const request = await turn("What reminders do I have?", ["list_reminders"]);
    expect(report).not.toContain('"type":"function_call"');
    expect(await arrival(requested, "the handover")).toBe(1);
    expect(request).toContain('"name":"list_reminders"');
    expect(await turn("What else?", ["list_reminders"])).not.toContain('"type":"function_call"');
  } finally {
    await model.stop();
  }
});
