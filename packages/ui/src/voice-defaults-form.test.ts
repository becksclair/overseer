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

async function form() {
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
    capabilities: () => capabilities,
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
  bound.show(capabilities);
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
  expect(ui.persona.options.map(({ value }) => value)).toEqual(["sky", "marta", "base"]);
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

  ui.persona.pick("base");
  await ui.defaults.settled();
  expect(ui.voiceField.hidden).toBe(true);
  expect(ui.saved().persona_id).toBe("base");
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
