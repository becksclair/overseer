import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { join } from "node:path";
import { isPrivatePersona } from "@overseer/personas";
import type { VoiceSettings } from "@overseer/protocol";
import { temporaryDirectories } from "@overseer/test-support";
import { PHONE } from "./conversation-fixture.ts";
import { chooseLeg, type BrainSelection } from "./conversation-leg.ts";
import { Ledger } from "./ledger.ts";
import {
  append,
  beginDeletion,
  enrollPhone,
  exchange,
  reset,
  startSession,
  tick,
} from "./main-conversation-fixture.ts";

const directories = temporaryDirectories("overseer-leg-");
let path: string;
let ledger: Ledger;
beforeEach(() => {
  path = join(directories.make(), "ledger.sqlite");
  ledger = new Ledger(path);
  enrollPhone(ledger, PHONE);
});
afterEach(() => {
  ledger.close();
  directories.clean();
  setSystemTime();
});

const brain: BrainSelection = ({ operator }) => ({
  instanceId: operator.provider_instance_id,
  model: operator.model,
  options: [],
});
const choose = (deviceId?: string) => chooseLeg(ledger, deviceId, brain);

/** A leg that begins with the settings of now, on the desktop unless a device is named. */
function begin(sessionId: string, device?: string) {
  tick();
  ledger.startSessionConnection(
    sessionId,
    "openai",
    device ? "android" : "desktop",
    ledger.defaultSettings().settings,
    device,
  );
  connected(sessionId);
}
function connected(sessionId: string) {
  tick();
  append(ledger, sessionId, {
    type: "SessionReady",
    source: "system",
    payload: { owner: "desktop", resumed: false },
  });
}
function change(settings: (now: VoiceSettings) => VoiceSettings) {
  const { settings: now, revision } = ledger.defaultSettings();
  ledger.updateDefaultSettings(revision, settings(now));
}

const anotherVoice = (now: VoiceSettings) => {
  const { voices, voiceOptions } = ledger.personaPackage(now.persona_id);
  const voice = voiceOptions!.openai!.find(({ id }) => id !== voices.openai)!.id;
  return { ...now, realtime: { ...now.realtime, voice } };
};

describe("a device goes on with", () => {
  test("a leg that keeps its name until it begins, also after a restart", () => {
    const first = choose();
    expect(first).toEqual({
      sessionId: expect.any(String),
      provider: "openai",
      mode: "start",
    });
    expect(choose()).toEqual(first);
    expect(choose(PHONE).sessionId).not.toBe(first.sessionId);
    ledger.close();
    ledger = new Ledger(path);
    expect(choose()).toEqual(first);

    begin(first.sessionId);
    expect(choose()).toEqual({ ...first, mode: "resume" });
    expect(choose(PHONE).mode).toBe("start");
  });

  test("its own leg that connected last", () => {
    begin("older");
    begin("newer");
    begin("phone", PHONE);
    expect(choose().sessionId).toBe("newer");
    connected("older");
    expect(choose().sessionId).toBe("older");
    expect(choose(PHONE).sessionId).toBe("phone");
  });

  test("never the phone line, a public persona or a leg that is being deleted", () => {
    startSession(ledger, "line", { phoneCall: true, persona: "sky" });
    begin("deleted");
    const finish = beginDeletion(ledger, "line", "deleted");
    expect(choose().mode).toBe("start");
    finish();
    expect(choose().mode).toBe("start");
  });

  test("a new name after its new leg was deleted", () => {
    startSession(ledger, "line", { phoneCall: true });
    const first = choose();
    begin(first.sessionId);
    beginDeletion(ledger, "line", first.sessionId)();
    const next = choose();
    expect(next.mode).toBe("start");
    expect(next.sessionId).not.toBe(first.sessionId);
    expect(choose()).toEqual(next);
  });
});

describe("a new leg begins", () => {
  test.each([
    [
      "persona",
      (now: VoiceSettings) => ({
        ...now,
        persona_id: ledger
          .personaCatalog()
          .map(({ id }) => id)
          .find((id) => isPrivatePersona(id) && id !== now.persona_id)!,
      }),
    ],
    ["voice", anotherVoice],
    [
      "Brain",
      (now: VoiceSettings) => ({ ...now, operator: { ...now.operator, model: "another-model" } }),
    ],
  ] as const)("once the %s was changed, and the old one is back with it", (_, settings) => {
    begin("before");
    const { settings: old } = ledger.defaultSettings();
    change(settings);
    const next = choose();
    expect(next.mode).toBe("start");
    begin(next.sessionId);
    expect(choose()).toEqual({ ...next, mode: "resume" });
    change(() => old);
    expect(choose()).toMatchObject({ sessionId: "before", mode: "resume" });
  });

  test("not for how fast or thoroughly the Brain works", () => {
    begin("before");
    change((now) => ({
      ...now,
      operator: {
        ...now.operator,
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    }));
    expect(choose().sessionId).toBe("before");
  });

  test("after a secret was opened, and a Reset takes that back", () => {
    begin("before");
    ledger.conversation.withhold("before");
    expect(choose().mode).toBe("start");
    reset(ledger, "before");
    expect(choose().sessionId).toBe("before");
  });
});

/** Nothing about the leg fits any more. */
const outdate = () => {
  ledger.conversation.withhold("before");
  change((now) => ({ ...now, realtime: { ...now.realtime, speech_eagerness: "low" } }));
};

describe("whatever changed, a device stays with", () => {
  test("a call", () => {
    begin("before");
    outdate();
    ledger.liveCallId = (sessionId) => (sessionId === "before" ? "call" : undefined);
    expect(choose()).toMatchObject({ sessionId: "before", mode: "resume" });
    ledger.liveCallId = () => undefined;
    expect(choose().mode).toBe("start");
  });

  test.each(["queued", "active"])("a request that is %s", (state) => {
    begin("before");
    begin("after");
    outdate();
    const taskId = exchange(ledger, "before", "Question", "Answer");
    ledger.database.exec("PRAGMA foreign_keys = OFF");
    ledger.database.run(
      `INSERT INTO task_dispatches (command_id, session_id, task_id, connection_epoch,
         instruction, state, queued_at, created_at, updated_at)
       VALUES ('command', 'before', ?, 1, '', ?, '', '', '')`,
      [taskId, state],
    );
    expect(choose()).toMatchObject({ sessionId: "before", mode: "resume" });
    ledger.database.run("UPDATE task_dispatches SET state = 'completed'");
    expect(choose().mode).toBe("start");
  });

  test("a helper that runs", () => {
    begin("before");
    outdate();
    ledger.subagents.create({
      agentId: "helper",
      voiceSessionId: "before",
      threadGeneration: 1,
      agentType: "general",
      taskName: "Compare tents",
      plugins: [],
      model: { instanceId: "brain", model: "test", options: [] },
    });
    ledger.database.run("UPDATE brain_subagents SET status = 'running'");
    expect(choose()).toMatchObject({ sessionId: "before", mode: "resume" });
    ledger.database.run("UPDATE brain_subagents SET status = 'completed'");
    expect(choose().mode).toBe("start");
  });
});
