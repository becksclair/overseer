import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import {
  DEFAULT_VOICE_SETTINGS,
  type DefaultSettingsRecord,
  type SettingsCapabilities,
} from "@overseer/protocol";
import { bindVoiceDefaults } from "./voice-defaults-form.ts";
import { createVoiceDefaults, type DefaultsWriteResult } from "./voice-defaults.ts";

ownClock();

class ElementStub extends EventTarget {
  id = "";
  value = "";
  hidden = false;
  disabled = false;
  className = "";
  type = "";
  focused = 0;
  style = { display: "" };
  dataset: Record<string, string> = {};
  options: ElementStub[] = [];
  children: ElementStub[] = [];
  following: ElementStub[] = [];
  attributes = new Map<string, string>();
  #text = "";
  readonly ownerDocument: DocumentStub;
  constructor(document: DocumentStub) {
    super();
    this.ownerDocument = document;
  }
  get textContent() {
    return this.#text;
  }
  set textContent(value: string) {
    this.#text = value;
  }
  closest() {
    return null;
  }
  after(node: ElementStub) {
    this.following.push(node);
  }
  append(...children: ElementStub[]) {
    this.children.push(...children);
  }
  replaceChildren(...options: ElementStub[]) {
    this.options = options;
    this.value = options[0]?.value ?? "";
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  focus() {
    this.focused++;
  }
  click() {
    this.dispatchEvent(new Event("click"));
  }
  pick(value: string) {
    this.value = value;
    this.dispatchEvent(new Event("change"));
  }
}
class DocumentStub {
  body = {};
  activeElement = this.body;
  trigger = new ElementStub(this);
  createElement() {
    return new ElementStub(this);
  }
  getElementById() {
    return this.trigger;
  }
}

const capabilities = {
  personas: [
    {
      id: "sky",
      revision: 3,
      displayName: "Kate",
      voices: [
        { id: "alto", label: "Velvet Alto" },
        { id: "bright", label: "Bright" },
      ],
    },
    {
      id: "marta",
      revision: 1,
      displayName: "Marta",
      voices: [
        { id: "marin", label: "Marin" },
        { id: "cedar", label: "Cedar" },
      ],
    },
    { id: "base", revision: 1, displayName: "Base" },
    { id: "renata", revision: 1, displayName: "Renata" },
    { id: "kate-public", revision: 2, displayName: "Kate (Public)", audience: "public" },
  ],
  realtime: {
    models: [
      { id: "gpt-live-1.2", label: "GPT-Live 1.2", selectable: true },
      { id: "retired", label: "Retired", selectable: false },
    ],
    speech_eagerness: {
      default: "medium",
      options: [
        { id: "low", label: "Patient" },
        { id: "medium", label: "Balanced" },
        { id: "high", label: "Snappy" },
      ],
    },
  },
  operator: { providers: [] },
  brains: ["deepseek", "glm"].map((model) => ({
    provider: "fireworks",
    provider_label: "Fireworks",
    model,
    model_label: model,
    effort: { id: "reasoningEffort", values: ["low", "high"], default: "high" },
    speeds: [],
  })),
} as unknown as SettingsCapabilities;

const chatModel = (model: string) => ({
  provider: "anthropic",
  provider_label: "Anthropic",
  model,
  model_label: model,
  effort: { id: "reasoningEffort", values: ["low", "medium", "high"], default: "medium" },
  speeds: [],
});
/** A daemon that offers a choice for the chat, with one account that it does not have. */
const withChat = {
  ...capabilities,
  brain_use: { unconnected: [], now: { model: "deepseek", model_label: "deepseek" } },
  chat: {
    choices: [chatModel("sonnet"), chatModel("opus")],
    unconnected: [
      {
        provider: "openai-codex",
        provider_label: "ChatGPT",
        model: "astra",
        model_label: "Astra",
      },
    ],
    now: { model: "sonnet", model_label: "sonnet" },
  },
} as unknown as SettingsCapabilities;

async function form(offered = capabilities) {
  let record = {
    revision: 1,
    settings: {
      ...DEFAULT_VOICE_SETTINGS,
      realtime: { ...DEFAULT_VOICE_SETTINGS.realtime, voice: "bright" },
    },
  } as DefaultSettingsRecord;
  const replies: DefaultsWriteResult[] = [];
  const defaults = createVoiceDefaults({
    read: async () => record,
    async write({ expectedRevision, settings }) {
      const reply = replies.shift();
      if (reply) return reply;
      if (expectedRevision !== record.revision) return { kind: "conflict", current: record };
      record = { revision: record.revision + 1, settings };
      return { kind: "saved", record };
    },
    capabilities: () => offered,
  });
  const document = new DocumentStub();
  const names = [
    "persona",
    "voiceField",
    "voice",
    "model",
    "pacing",
    "brainModelField",
    "brainModel",
    "effort",
    "note",
    "brainNow",
    "chatModelField",
    "chatModel",
    "chatEffortField",
    "chatEffort",
    "chatNote",
    "chatNow",
  ] as const;
  const elements = Object.fromEntries(
    names.map((name) => [name, new ElementStub(document)]),
  ) as Record<(typeof names)[number], ElementStub>;
  const statuses: string[] = [];
  const refreshed: ElementStub[] = [];
  const bound = bindVoiceDefaults({
    defaults,
    elements: elements as never,
    status: (text) => void (statuses.at(-1) !== text && statuses.push(text)),
    refreshSelect: (select) => refreshed.push(select as unknown as ElementStub),
  });
  await defaults.refresh();
  bound.show(offered);
  const problem = (after: ElementStub) => {
    const row = after.following[0]!;
    const [text, actions] = row.children as [ElementStub, ElementStub];
    const [retry, discard] = actions.children as [ElementStub, ElementStub];
    return { row, text, retry, discard };
  };
  return {
    ...elements,
    defaults,
    document,
    statuses,
    refreshed,
    replies,
    problem,
    bound,
    saved: () => record.settings,
    elsewhere: (settings: DefaultSettingsRecord["settings"]) =>
      (record = { revision: record.revision + 1, settings }),
  };
}

test("each control saves on change, and the status follows the write", async () => {
  const ui = await form();
  expect([ui.persona.value, ui.voice.value, ui.pacing.value]).toEqual(["sky", "bright", "medium"]);
  expect(ui.voice.dataset.personaId).toBe("sky");
  expect(ui.model.options.map(({ value }) => value)).toEqual(["gpt-live-1.2"]);
  expect(ui.statuses).toEqual([""]);

  ui.pacing.pick("high");
  expect(ui.statuses).toEqual(["", "Saving…"]);
  expect(ui.saved().realtime.speech_eagerness).toBeUndefined();
  await ui.defaults.settled();
  expect(ui.statuses).toEqual(["", "Saving…", "Saved for the next time you talk"]);
  expect(ui.saved().realtime.speech_eagerness).toBe("high");
});

test("personas for phone calls with other people are not offered", async () => {
  const ui = await form();
  expect(ui.persona.options.map(({ value }) => value)).toEqual(["sky", "marta", "renata"]);
});

test("a new persona offers and saves its own voices, or none when it has no choice", async () => {
  const ui = await form();
  ui.persona.pick("marta");
  expect(ui.voice.dataset.personaId).toBe("marta");
  expect(ui.voice.options.map(({ textContent }) => textContent)).toEqual(["Marin", "Cedar"]);
  expect(ui.refreshed).toContain(ui.voice);
  ui.persona.pick("sky");
  expect(ui.voice.value).toBe("bright");
  await ui.defaults.settled();
  expect(ui.saved()).toMatchObject({ persona_id: "sky", realtime: { voice: "bright" } });

  ui.persona.pick("renata");
  await ui.defaults.settled();
  expect(ui.voiceField.hidden).toBe(true);
  expect(ui.saved().persona_id).toBe("renata");
  expect(ui.saved().realtime).not.toHaveProperty("voice");
});

test("a new Brain model saves with its own effort, not the one shown for the last model", async () => {
  const ui = await form();
  expect(ui.effort.value).toBe("low");
  ui.brainModel.pick("glm");
  await ui.defaults.settled();
  const options = Object.fromEntries(
    ui.saved().operator.options.map(({ id, value }) => [id, value]),
  );
  expect(options).toMatchObject({
    brainModel: "glm",
    reasoningEffort: "high",
    "brainEffort:deepseek": "low",
  });
  expect(ui.note.textContent).not.toContain("Uses ");
});

test("the chat has its own model and effort, and leaves the Brain's alone", async () => {
  const ui = await form(withChat);
  expect(ui.chatModel.options.map((option) => [option.textContent, option.disabled])).toEqual([
    ["sonnet", false],
    ["opus", false],
    ["Astra", true],
  ]);
  expect(ui.chatModel.options[2]!.dataset.description).toBe("Account not connected");
  expect([ui.chatModel.value, ui.chatEffort.value]).toEqual(["sonnet", "medium"]);
  expect([ui.brainModel.value, ui.effort.value]).toEqual(["deepseek", "low"]);

  const before = ui.saved().operator.options;
  ui.chatModel.pick("opus");
  ui.chatEffort.pick("high");
  await ui.defaults.settled();
  expect(ui.statuses.at(-1)).toBe("Saved for your next message");
  expect(ui.saved().operator.options).toEqual([
    ...before,
    { id: "chatModel", value: "opus" },
    { id: "chatEffort:opus", value: "high" },
  ]);
  // Each model has its own effort here too.
  ui.chatModel.pick("sonnet");
  expect(ui.chatEffort.value).toBe("medium");
  ui.chatModel.pick("opus");
  expect(ui.chatEffort.value).toBe("high");

  ui.brainModel.pick("glm");
  await ui.defaults.settled();
  expect([ui.chatModel.value, ui.chatEffort.value]).toEqual(["opus", "high"]);
  expect(ui.statuses.at(-1)).toBe("Saved for the next time you talk");
});

test("a daemon without a choice for the chat shows none", async () => {
  const ui = await form();
  for (const hidden of [
    ui.chatModelField,
    ui.chatEffortField,
    ui.chatNote,
    ui.chatNow,
    ui.brainNow,
  ])
    expect(hidden.hidden).toBe(true);
});

test("Settings says which model answers now, without touching a list that may be open", async () => {
  const ui = await form(withChat);
  expect(ui.chatNow.textContent).toBe("Now: sonnet.");
  const lists = [ui.chatModel.options, ui.brainModel.options];
  for (const [because, text] of [
    ["busy", "Now: Terra, until its present work is done. Then sonnet."],
    ["unavailable", "Now: Terra, because sonnet was unavailable."],
    ["not_connected", "Now: Terra, because the account for sonnet is not connected."],
  ] as const) {
    const now = {
      model: "terra",
      model_label: "Terra",
      instead_of: { model_label: "sonnet", because },
    };
    await ui.bound.refresh(
      async () => ({ ...withChat, chat: { ...withChat.chat!, now } }),
      () => {},
    );
    expect(ui.chatNow.textContent).toBe(text);
    expect(ui.brainNow.textContent).toBe("Now: deepseek.");
  }
  expect([ui.chatModel.options, ui.brainModel.options]).toEqual(lists);
  expect(ui.chatModel.options).toBe(lists[0]!);
});

test("the chat keeps a model that has lost its account, and Settings says so", async () => {
  const { now: _now, ...chat } = withChat.chat!;
  const ui = await form({ ...withChat, chat: { ...chat, first_unconnected: true } });
  const shown = () =>
    ui.chatModel.options.map(({ textContent, disabled, dataset }) => [
      textContent,
      disabled,
      dataset.description,
    ]);
  expect(ui.chatModel.value).toBe("sonnet");
  expect(shown()).toEqual([
    ["sonnet", false, "Account not connected"],
    ["opus", false, undefined],
    ["Astra", true, "Account not connected"],
  ]);
  expect(ui.chatNow.textContent).toBe("The account for sonnet is not connected.");
  expect(ui.chatNow.hidden).toBe(false);
});

test("an answer that was overtaken by a newer one changes nothing", async () => {
  const ui = await form(withChat);
  const adopted: string[] = [];
  const older = Promise.withResolvers<SettingsCapabilities>();
  const answer = (model: string) => ({
    ...withChat,
    chat: { ...withChat.chat!, now: { model, model_label: model } },
  });
  const adopt = ({ chat }: SettingsCapabilities) => void adopted.push(chat!.now!.model);
  const first = ui.bound.refresh(() => older.promise, adopt);
  await ui.bound.refresh(async () => answer("opus"), adopt);
  older.resolve(answer("sonnet"));
  await first;
  expect(ui.chatNow.textContent).toBe("Now: opus.");
  expect(adopted).toEqual(["opus"]);
});

test("a chat that follows the Brain says so until the owner picks a model", async () => {
  const chat = { ...withChat.chat!, follows_brain: true as const };
  const ui = await form({ ...withChat, chat });
  expect(ui.chatModel.options[0]!.textContent).toBe("Same as the Brain");
  expect(ui.chatModel.value).toBe("");
  expect(ui.chatEffort.disabled).toBe(true);
  ui.chatModel.pick("opus");
  await ui.defaults.settled();
  expect([ui.chatModel.value, ui.chatEffort.value]).toEqual(["opus", "medium"]);
});

test("a failed save is explained beside its own field and can be retried or undone", async () => {
  const ui = await form();
  ui.replies.push({ kind: "refused", reason: "Not available" });
  ui.pacing.pick("low");
  await ui.defaults.settled();
  const { row, text, retry, discard } = ui.problem(ui.pacing);
  expect(row.hidden).toBe(false);
  expect(text.textContent).toBe("Not saved. Not available.");
  expect(text.attributes.get("role")).toBe("alert");
  expect(retry.attributes.get("aria-label")).toBe("Retry: reply pacing");
  expect(ui.problem(ui.voiceField).row.hidden).toBe(true);
  expect(ui.statuses.at(-1)).toBe("Some changes are not saved");
  expect(ui.pacing.value).toBe("low");

  discard.click();
  await ui.defaults.settled();
  expect(row.hidden).toBe(true);
  expect(ui.pacing.value).toBe("medium");
  await Bun.sleep(60);
  expect(ui.document.trigger.focused).toBe(1);
});

test("a change on another device is offered as a choice, and unrelated controls are left alone", async () => {
  const ui = await form();
  const { settings } = await ui.defaults.refresh();
  ui.elsewhere({ ...settings, realtime: { ...settings.realtime, speech_eagerness: "low" } });
  const voices = ui.voice.options;
  ui.pacing.pick("high");
  await ui.defaults.settled();
  const { text, retry, discard } = ui.problem(ui.pacing);
  expect(text.textContent).toBe("Changed on another device. Your choice is not saved.");
  expect([retry.textContent, discard.textContent]).toEqual(["Use mine", "Keep theirs"]);
  expect(ui.voice.options).toBe(voices);

  discard.click();
  await ui.defaults.settled();
  expect(ui.pacing.value).toBe("low");
  expect(ui.saved().realtime.speech_eagerness).toBe("low");
});
