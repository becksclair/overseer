/** What the pool knows of a draft, whatever order the answers of its connector come in. */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installMessenger } from "./messenger-plugin-fixture.ts";
import { Ledger } from "./ledger.ts";

const text = "I'll bring the lamp on Friday.";
const messenger = { plugin: "messenger", server: "messenger" };

async function startPool() {
  const dir = mkdtempSync(join(tmpdir(), "overseer-drafts-"));
  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  const app = await installMessenger(dir, ledger);
  ledger.plugins.upsertInstallation({
    plugin: "messenger",
    enabled: true,
    permissionTier: "full_access",
  });
  const { pool } = app.workers;
  let key = "";
  /** Saves the draft and keeps what the caller hears of it. */
  function save(proof: string) {
    const heard: string[] = [];
    const saving = pool.callTool(
      messenger,
      "save_draft",
      { text, proof },
      {
        onDraft(draft, state) {
          ({ key } = draft);
          heard.push(state);
        },
      },
    );
    return { heard, saving };
  }
  return {
    app,
    save,
    send: () => pool.callTool(messenger, "send_message", { text, proof: "v1" }),
    standing: () => pool.standingDraft(key),
    async [Symbol.asyncDispose]() {
      await app.close();
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a draft that is sent while its text is read does not stand again", async () => {
  await using at = await startPool();
  const show = at.app.holdShown();
  const { heard, saving } = at.save("v1");
  await until(() => heard.length > 0);
  expect(at.standing()).toBeDefined();
  await at.send();
  show();
  await saving;
  expect(heard).toEqual(["saved", "read", "sent"]);
  expect(at.standing()).toBeUndefined();
});

test.each(["", ", also with a send in between"])(
  "an earlier save that is answered late does not replace a newer one%s",
  async (between) => {
    await using at = await startPool();
    const answerFirst = at.app.holdAnswers();
    const first = at.save("v1");
    await until(() => at.app.calls.length === 1);
    at.app.holdAnswers()();
    if (between) await at.send();
    await at.save("v2").saving;
    answerFirst();
    await first.saving;
    expect(first.heard).toEqual(["saved", "read"]);
    expect(at.standing()?.withdrawal?.arguments).toMatchObject({ proof: "v2" });
    expect(at.standing()).not.toHaveProperty("mayBeGone");
  },
);

test("what a draft said before it was saved again is not told of it", async () => {
  await using at = await startPool();
  await at.save("v1").saving;
  expect(at.standing()?.message?.text).toBe(text);
  const show = at.app.holdShown();
  const { heard, saving } = at.save("v2");
  await until(() => heard.length > 0);
  expect(at.standing()).toBeDefined();
  expect(at.standing()).not.toHaveProperty("message");
  show();
  await saving;
  expect(at.standing()?.message?.text).toBe(text);
});

test("a draft that is saved again after a send stands", async () => {
  await using at = await startPool();
  await at.save("v1").saving;
  await at.send();
  expect(at.standing()).toBeUndefined();
  await at.save("v2").saving;
  expect(at.standing()).toMatchObject({ id: text });
  expect(at.standing()).not.toHaveProperty("mayBeGone");
});
