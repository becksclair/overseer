import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { join } from "node:path";
import { isPrivatePersona } from "@overseer/personas";
import type { VoiceSettings } from "@overseer/protocol";
import { temporaryDirectories } from "@overseer/test-support";
import { delegate, PHONE } from "./conversation-fixture.ts";
import { newQuestionId } from "./ask-owner.ts";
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
  inCall = undefined;
  followsSettings = false;
});

const brain: BrainSelection = ({ operator }) => ({
  instanceId: operator.provider_instance_id,
  model: operator.model,
  options: [],
});
let inCall: string | undefined;
let followsSettings = false;
const choose = (deviceId?: string) =>
  chooseLeg(ledger, deviceId, {
    brainSelection: brain,
    followsSettings,
    hasLiveCall: (sessionId) => sessionId === inCall,
  });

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
function connected(sessionId: string, visit?: true) {
  tick();
  append(ledger, sessionId, {
    type: "SessionReady",
    source: "system",
    payload: { owner: "desktop", resumed: false, ...(visit && { visit }) },
  });
}
function change(settings: (now: VoiceSettings) => VoiceSettings) {
  const { settings: now, revision } = ledger.defaultSettings();
  ledger.updateDefaultSettings(revision, settings(now));
}

const anotherBrain = (now: VoiceSettings) => ({
  ...now,
  operator: { ...now.operator, model: "another-model" },
});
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

test("the leg that connected last is known also after the clock was set back", () => {
  setSystemTime(new Date("2026-03-10T09:00:00.000Z"));
  begin("older");
  begin("newer");
  setSystemTime(new Date("2026-03-09T09:00:00.000Z"));
  connected("older");
  expect(choose().sessionId).toBe("older");
  begin("latest");
  expect(choose().sessionId).toBe("latest");
  connected("newer");
  expect(choose().sessionId).toBe("newer");
});

describe("a visit to an older leg", () => {
  beforeEach(() => {
    begin("oldest");
    begin("older");
    begin("current");
  });

  test("leaves the device where it was, also after another one and a restart", () => {
    connected("older", true);
    reset(ledger, "older");
    expect(choose().sessionId).toBe("current");
    connected("older", true);
    connected("oldest", true);
    expect(choose().sessionId).toBe("current");
    ledger.close();
    ledger = new Ledger(path);
    expect(choose().sessionId).toBe("current");

    connected("oldest");
    expect(choose().sessionId).toBe("oldest");
  });

  test("takes nothing from the last use of that leg", () => {
    connected("older");
    connected("older", true);
    connected("older", true);
    expect(choose().sessionId).toBe("older");
  });

  test("is no visit any more once the owner writes or says something there", () => {
    connected("older", true);
    append(ledger, "older", {
      type: "TaskAccepted",
      taskId: "started-elsewhere",
      source: "system",
      payload: { title: "Compare tents" },
    });
    expect(choose().sessionId).toBe("current");
    exchange(ledger, "older", "Compare two tents", "The lighter one is cheaper.");
    expect(choose().sessionId).toBe("older");

    connected("oldest", true);
    expect(choose().sessionId).toBe("older");
    append(ledger, "oldest", {
      type: "UserTurnFinal",
      source: "openai",
      payload: { turnId: "turn", text: "And the stove?" },
    });
    connected("oldest", true);
    expect(choose().sessionId).toBe("oldest");
    connected("current");
    expect(choose().sessionId).toBe("current");
  });

  test("keeps the recorded times apart while the clock was set back", () => {
    setSystemTime(new Date("2026-03-01T09:00:00.000Z"));
    connected("older", true);
    connected("current");
    exchange(ledger, "older", "Compare two tents", "The lighter one is cheaper.");
    expect(choose().sessionId).toBe("current");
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
    ["Brain", anotherBrain],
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

  test("not for another Brain that its thread takes over", () => {
    begin("before");
    followsSettings = true;
    change(anotherBrain);
    expect(choose().sessionId).toBe("before");
    change(anotherVoice);
    expect(choose().mode).toBe("start");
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

const dispatch = (
  sessionId: string,
  state: string,
  taskId = exchange(ledger, sessionId, "Question", "Answer"),
) => {
  ledger.database.exec("PRAGMA foreign_keys = OFF");
  ledger.database.run(
    `INSERT INTO task_dispatches (command_id, session_id, task_id, connection_epoch,
       instruction, state, queued_at, created_at, updated_at)
     VALUES (?1, ?2, ?1, 1, '', ?3, '', '', '')`,
    [taskId, sessionId, state],
  );
};

test("a call comes before what runs, and that before what waits its turn", () => {
  begin("calling");
  begin("running");
  begin("waiting");
  dispatch("waiting", "queued");
  dispatch("running", "active");
  expect(choose().sessionId).toBe("running");
  inCall = "calling";
  expect(choose().sessionId).toBe("calling");
  inCall = undefined;
  ledger.database.run("UPDATE task_dispatches SET state = 'completed' WHERE state = 'active'");
  expect(choose().sessionId).toBe("waiting");
});

test("a call that waits for a queued request does not make that request run", () => {
  begin("running");
  begin("waiting");
  dispatch("running", "active");
  dispatch("waiting", "queued");
  const [{ task }] = ledger.database
    .query("SELECT task_id AS task FROM task_dispatches WHERE state = 'queued'")
    .all() as [{ task: string }];
  delegate(ledger, "waiting", "call", task);
  ledger.database.run("UPDATE delegations SET callback_state = 'waiting_terminal'");
  expect(choose().sessionId).toBe("running");
  // Neither does what the owner did to it meanwhile.
  ledger.database.exec("PRAGMA foreign_keys = OFF");
  ledger.database.run(
    `INSERT INTO operator_actions (command_id, session_id, task_id, kind, state, created_at,
       updated_at) VALUES ('stop', 'waiting', ?, 'abort', 'pending', '', '')`,
    [task],
  );
  expect(choose().sessionId).toBe("running");
  ledger.database.run("UPDATE task_dispatches SET state = 'completed' WHERE state = 'active'");
  expect(choose().sessionId).toBe("waiting");
});

describe("whatever changed, a device stays with", () => {
  test("a call", () => {
    begin("before");
    outdate();
    inCall = "before";
    expect(choose()).toMatchObject({ sessionId: "before", mode: "resume" });
    inCall = undefined;
    expect(choose().mode).toBe("start");
  });

  test.each(["queued", "active"])("a request that is %s", (state) => {
    begin("before");
    begin("after");
    outdate();
    dispatch("before", state);
    expect(choose()).toMatchObject({ sessionId: "before", mode: "resume" });
    ledger.database.run("UPDATE task_dispatches SET state = 'completed'");
    expect(choose().mode).toBe("start");
  });

  test("no request that only waits for their answer", () => {
    begin("before");
    outdate();
    const questionId = newQuestionId();
    append(ledger, "before", {
      type: "TaskQuestion",
      payload: {
        questionId,
        prompt: "Which one?",
        questions: [{ header: "", question: "Which one?", options: [], custom: true }],
      },
      taskId: "asks",
    });
    dispatch("before", "queued", "asks");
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

// A daemon that stops in the middle leaves the first for good, and nothing ends the second.
test.each(["sending", "indeterminate"])("a result for a call that stays %s keeps none", (state) => {
  begin("before");
  delegate(ledger, "before", "call", exchange(ledger, "before", "Question", "Answer"));
  outdate();
  ledger.database.run("UPDATE delegations SET callback_state = ?", [state]);
  expect(choose().mode).toBe("start");
});
