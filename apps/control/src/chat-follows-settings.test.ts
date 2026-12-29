/** Typed chat runs on the model that the owner has picked for it in Settings, beside the Brain's. */
import { afterEach, describe, expect, test } from "bun:test";
import {
  FIREWORKS_BRAIN_MODEL,
  FIREWORKS_GLM_MODEL,
  type OperatorModelSelection,
} from "@overseer/operator-contract";
import {
  type ObjectiveGrant,
  type OperatorSettings,
  type SettingsCapabilities,
  settingsCapabilitiesSchema,
  type VoiceSettings,
  withBrainChoice,
  withChatChoice,
} from "@overseer/protocol";
import { until } from "@overseer/test-support";
import {
  connect,
  daemonParts,
  onCleanup,
  outcomes,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { MAC, session } from "./chat-lane-fixture.ts";
import {
  chatModelFromEnvironment,
  DEFAULT_BRAIN_MODEL,
  type OfferedModel,
} from "./operator-drivers.ts";
import {
  SESSION_PLAN_READ_TOOL_NAME,
  SESSION_PLAN_UPDATE_TOOL_NAME,
} from "./session-plan-store.ts";
import { startTypedWork, write } from "./typed-work-fixture.ts";

/** What both lanes begin on here, and another model that both can run. */
const OLD = FIREWORKS_BRAIN_MODEL;
const NEW = FIREWORKS_GLM_MODEL;

useBrainDaemon();

/** What the daemon reported. A thread that keeps its model for a reason is no error. */
const errors: unknown[] = [];
const onError = (error: unknown) => void errors.push(error);
afterEach(() => expect(errors.splice(0)).toEqual([]));

type At = Awaited<ReturnType<typeof session>>;
type Runtime = Pick<At["work"], "runtime">;

const modelsOf = ({ work: { ledger } }: At) => ({
  work: ledger.operatorBinding(MAC)?.modelId,
  chat: ledger.operatorBinding(MAC, "chat")?.modelId,
});

/** Saves a pick in Settings, as an app does. */
async function save(
  { runtime }: Runtime,
  change: (operator: OperatorSettings) => OperatorSettings,
): Promise<void> {
  const url = `http://127.0.0.1:${runtime.port}/v1/settings/defaults?chatChoices=1`;
  const { revision, settings } = (await (await fetch(url)).json()) as {
    revision: number;
    settings: VoiceSettings;
  };
  const saved = await fetch(url, {
    method: "PATCH",
    body: JSON.stringify({
      expectedRevision: revision,
      settings: { ...settings, operator: change(settings.operator) },
    }),
  });
  expect(saved.status).toBe(200);
}
const pickForChat = (at: At, model: string, effort?: string) =>
  save(at.work, (operator) => withChatChoice(operator, model, effort));

/** What Settings has to show, as an app of today asks for it. */
async function offered({ runtime }: Runtime, flags = "&chatChoices=1") {
  const url = `http://127.0.0.1:${runtime.port}/v1/settings/capabilities?includeBrain=1&brainChoices=1`;
  const body: SettingsCapabilities = await (await fetch(url + flags)).json();
  return settingsCapabilitiesSchema.parse(body);
}

/** Sends the owner's words and returns once the request is at the model. */
async function ask(at: At, id: string, words: string) {
  const owner = await at.owner();
  owner.socket.send(task(MAC, owner.socket.epoch, id, words));
  await until(() => at.work.state(id) === "active");
  return owner;
}
const ended = ({ work }: At, id: string) =>
  outcomes(work.ledger, MAC).some(({ taskId }) => taskId === `task-${id}`);

describe("the next message in the chat", () => {
  test("runs on the picked model and effort, knows what came before, and leaves the work alone", async () => {
    const at = await session({ onError });
    await at.typed("Ottilie is my aunt", "Noted.");
    expect(modelsOf(at)).toEqual({ work: undefined, chat: OLD });
    await at.onCall("Look up the ferns", "Done.");

    await pickForChat(at, NEW, "high");
    expect(modelsOf(at)).toEqual({ work: OLD, chat: NEW });
    const text = await at.typed("Who is Ottilie?", "Your aunt.");
    expect(text).toContain("Ottilie is my aunt");
    expect(at.work.askedOf().at(-1)).toEqual([NEW, "high"]);

    await at.onCall("And the moss", "Done.");
    expect(at.work.askedOf().at(-1)![0]).toBe(OLD);
    expect(modelsOf(at)).toEqual({ work: OLD, chat: NEW });
  });

  test("stays on its model when the Brain's changes", async () => {
    const at = await session({ onError });
    await at.typed("Hello", "Hello.");
    await at.onCall("Look up the ferns", "Done.");
    await save(at.work, (operator) => withBrainChoice(operator, NEW, undefined));
    await at.typed("Still there?", "Yes.");
    expect(at.work.askedOf().at(-1)![0]).toBe(OLD);
    expect(modelsOf(at)).toEqual({ work: NEW, chat: OLD });
  });

  test("takes over a new effort in the same thread, and each model keeps its own", async () => {
    const at = await session({ onError });
    const effortOf = async (words: string) => {
      await at.typed(words, "Yes.");
      return at.work.askedOf().at(-1);
    };
    expect(await effortOf("One")).toEqual([OLD, "low"]);
    await pickForChat(at, OLD, "max");
    expect(await effortOf("Two")).toEqual([OLD, "max"]);
    expect(at.ledger.operatorGeneration(MAC, "chat")?.threadGeneration).toBe(2);

    await pickForChat(at, NEW);
    expect(await effortOf("Three")).toEqual([NEW, "low"]);
    await pickForChat(at, OLD);
    expect(await effortOf("Four")).toEqual([OLD, "max"]);
  });

  test("a goal started in chat keeps its agreement and takes the current chat choice at each wake", async () => {
    const work = await startTypedWork({ onError }, { isOn: true, goalsAcrossProviders: true });
    const { say } = await work.owner(MAC);
    const store = work.ledger.objectives;
    const next = {
      kind: "waiting",
      for: "person",
      text: "Ana’s answer",
      at: "2099-05-01T10:00:00Z",
    };
    const sol = "gpt-6.2-sol";
    await save(work, (op) => withChatChoice(op, sol, "high"));
    work.codex.answerTools("Understood.");
    const requestGoal = async (command: string, words: string, request: object) => {
      work.codex.callToolFor(words, "objectives", { request });
      await say(command, words, [], []);
      expect(work.codex.requests.at(-1)?.model).toBe(sol);
    };
    await requestGoal("dinner", "Arrange dinner with Ana.", {
      action: "start",
      title: "Dinner",
      goal: "Dinner with Ana",
      next: { kind: "waiting", for: "owner", text: "Shall I write?" },
    });
    const { id } = store.list()[0]!;
    const grant: ObjectiveGrant = {
      what: "Arrange dinner",
      actions: ["message"],
      contacts: [{ name: "Ana", destination: { kind: "whatsapp", chatId: "ana" } }],
    };
    await requestGoal("confirm", "Yes, message Ana.", {
      action: "allow_grant",
      id,
      grant,
      expectedRevision: store.read(id)!.revision,
      next,
    });
    expect(store.grants.current(id)?.terms).toEqual(grant);
    for (const [model, effort, text] of [
      [OLD, "low", "Thursday might work."],
      [NEW, "high", "Make it Friday."],
    ] as const) {
      await save(work, (op) => withChatChoice(op, model, effort));
      work.follow([
        ["finish_check", { outcome: "completed", observation: text, next }],
        { says: "Submitted." },
      ]);
      expect(store.recordReceipt(id, { receiptId: model, text })).toBe(true);
      await until(() => store.read(id)?.lastCheck?.text === text || errors.length > 0);
      expect(store.read(id)?.lastCheck?.text).toBe(text);
      expect(work.askedOf().at(-1)).toEqual([model, effort]);
      expect(store.grants.current(id)?.terms).toEqual(grant);
    }
  });

  test("still has the plan, and what was approved before", async () => {
    const at = await session({ onError });
    await at.typed("Plan the visit", "Planned.", [
      [
        SESSION_PLAN_UPDATE_TOOL_NAME,
        { expectedRevision: 0, ops: [{ op: "add", text: "Water the ferns" }] },
      ],
    ]);
    const [name, args] = write("See you at eight");
    await at.typed("Write to Nora", "It is on your screen.", [[name, { ...args, wait: false }]]);

    // The card belongs to a helper of this thread, so the thread keeps its model until then.
    await pickForChat(at, NEW);
    await at.typed("Is it sent?", "Not yet.");
    expect(modelsOf(at).chat).toBe(OLD);
    const owner = await at.owner();
    owner.approve(await owner.card());
    await until(() => at.work.ledger.subagents.sessionsAtWork().length === 0);
    expect(at.work.notes).toEqual(["send_message See you at eight"]);

    const after = await at.typed("And now?", "Yes.", [[SESSION_PLAN_READ_TOOL_NAME]]);
    expect(modelsOf(at).chat).toBe(NEW);
    expect(after).toContain("Water the ferns");
    expect(after).toContain("approved it there");
  });

  test("does not wait for what a call has left to do", async () => {
    const at = await session({ onError });
    await at.typed("Hello", "Hello.");
    const release = await at.leaveWorking("Ferns");
    await pickForChat(at, NEW);
    expect(modelsOf(at)).toEqual({ work: OLD, chat: NEW });
    await at.typed("Still there?", "Yes.");
    expect(at.work.askedOf().at(-1)![0]).toBe(NEW);
    release();
    await until(() => at.helpers().every(({ status }) => status === "completed"));
  });
});

describe("a pick while an answer is being written", () => {
  test("leaves that answer its model, and what was typed meanwhile has the new one", async () => {
    const at = await session({ onError });
    await at.typed("Hello", "Hello.");
    const release = at.work.keepBusy();
    const owner = await ask(at, "long", "Something long");
    await pickForChat(at, NEW, "high");
    await owner.leave("waits", "And this", []);
    expect(modelsOf(at).chat).toBe(OLD);
    const { chat } = await offered(at.work);
    expect(chat?.now).toEqual({
      model: OLD,
      model_label: expect.any(String),
      instead_of: { model_label: chat!.choices[1]!.model_label, because: "busy" },
    });

    release();
    await until(() => ended(at, "waits"));
    expect(at.work.askedOf().slice(-2)).toEqual([
      [OLD, "low"],
      [NEW, "high"],
    ]);
    expect(at.work.requests.at(-1)!.text).toContain("Something long");
    expect((await offered(at.work)).chat?.now).toEqual({
      model: NEW,
      model_label: chat!.choices[1]!.model_label,
    });
  });

  test("counts as it was last, also for a message that waited before it", async () => {
    const at = await session({ onError });
    await at.typed("Hello", "Hello.");
    const release = at.work.keepBusy();
    const owner = await ask(at, "long", "Something long");
    await owner.leave("waits", "And this", []);
    await pickForChat(at, NEW);
    await pickForChat(at, OLD);
    await pickForChat(at, NEW);
    release();
    await until(() => ended(at, "waits"));
    expect(
      at.work
        .askedOf()
        .slice(-2)
        .map(([model]) => model),
    ).toEqual([OLD, NEW]);
    // It has moved once.
    expect(at.ledger.operatorGeneration(MAC, "chat")?.threadGeneration).toBe(3);
  });

  test("survives a restart before the waiting message begins", async () => {
    const at = await session({ onError });
    await at.typed("Hello", "Hello.");
    const release = at.work.keepBusy();
    const owner = await ask(at, "long", "Something long");
    await owner.leave("waits", "And this", []);
    await pickForChat(at, NEW);
    await at.work.kill();
    release();
    await at.owner();
    await until(() => ended(at, "waits"));
    expect(at.work.ledger.operatorBinding(MAC, "chat")?.modelId).toBe(NEW);
    expect(at.work.askedOf().at(-1)![0]).toBe(NEW);
  });
});

/** A chat that begins with this model, whose account is missing. */
async function withoutAccount(chat: OperatorModelSelection, offers?: () => OfferedModel[]) {
  const parts = await daemonParts(() => ({ kind: "admin" }), undefined, [], chat, offers);
  const ledger = parts.openLedger("brain");
  const { runtime } = await parts.start(ledger);
  onCleanup(async () => {
    await runtime.close();
    ledger.close();
  });
  const socket = await connect(runtime.port!, MAC, { type: "start", owner: "desktop" });
  onCleanup(() => socket.close());
  return {
    now: async () => (await offered({ runtime })).chat?.now,
    brainNow: async () => (await offered({ runtime })).brain_use?.now,
    save: (change: (operator: OperatorSettings) => OperatorSettings) => save({ runtime }, change),
    async say(words: string) {
      const before = outcomes(ledger, MAC).length;
      socket.send(task(MAC, socket.epoch, crypto.randomUUID(), words));
      await until(() => outcomes(ledger, MAC).length > before);
      expect(outcomes(ledger, MAC).at(-1)).toMatchObject({ type: "TaskCompleted" });
    },
  };
}

describe("Settings", () => {
  test("offers the chat's own choice only where it has a lane, and only to an app that asks", async () => {
    const at = await session({ onError });
    const { chat, brain_use } = await offered(at.work);
    expect(chat).toMatchObject({
      choices: [{ model: OLD, effort: { default: "low" }, speeds: [] }, { model: NEW }],
      unconnected: [],
      now: { model: OLD },
    });
    expect(brain_use).toMatchObject({ unconnected: [], now: { model: OLD } });
    for (const flags of ["", "&chatChoices=0"]) {
      const old = await offered(at.work, flags);
      expect(old).not.toHaveProperty("chat");
      expect(old).not.toHaveProperty("brain_use");
    }

    await at.work.restart(() => (at.chatLane.isOn = false));
    expect(await offered(at.work)).not.toHaveProperty("chat");
  });

  const claude = chatModelFromEnvironment({});
  const TERRA = { model: DEFAULT_BRAIN_MODEL, model_label: "GPT-6.1 Terra" };

  test("says when another model answered in the usual one's place", async () => {
    const at = await withoutAccount(claude);
    expect(await at.now()).toEqual({ model: claude.model, model_label: "Claude Sonnet 5.6" });

    // There is no Anthropic key here, so the session's usual model answers.
    await at.say("Hello");
    expect(await at.now()).toEqual({
      ...TERRA,
      instead_of: { model_label: "Claude Sonnet 5.6", because: "unavailable" },
    });
    expect(await at.brainNow()).toEqual(TERRA);
  });

  test("names what answers for a model that the chat keeps without its account", async () => {
    const sol = { provider: "openai-codex", model: "gpt-6.2-sol" };
    const at = await withoutAccount(claude, () => [
      { provider: claude.instanceId, model: claude.model, isConnected: false },
      sol,
    ]);
    const now = {
      ...TERRA,
      instead_of: { model_label: "Claude Sonnet 5.6", because: "not_connected" as const },
    };
    expect(await at.now()).toEqual(now);
    await at.say("Hello");
    expect(await at.now()).toEqual(now);

    await at.save((operator) => withChatChoice(operator, sol.model, undefined));
    expect(await at.now()).toEqual({ model: sol.model, model_label: "GPT-6.2 Sol" });
  });

  test("names nothing where no model steps in for the one without an account", async () => {
    const [instanceId, model] = ["openai-codex", "gpt-6.3-astra"];
    const at = await withoutAccount({ instanceId, model, options: [] }, () => [
      { provider: instanceId, model, isConnected: false },
    ]);
    expect(await at.now()).toBeUndefined();
  });
});
