import { describe, expect, test } from "bun:test";
import {
  DEFAULT_VOICE_SETTINGS,
  type DefaultSettingsRecord,
  type SettingsCapabilities,
  type VoiceSettings,
} from "@overseer/protocol";
import {
  createVoiceDefaults,
  settingsScope,
  settingsScopeFeed,
  type DefaultsWriteResult,
} from "./voice-defaults.ts";

const brain = (model: string, ...speeds: string[]) => ({
  provider: "fireworks",
  provider_label: "Fireworks",
  model,
  model_label: model.toUpperCase(),
  effort: { id: "reasoningEffort", values: ["low", "high", "max"], default: "high" },
  speeds: speeds.map((id) => ({ id })),
});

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
    { id: "marta", revision: 1, displayName: "Marta", voices: [{ id: "marin", label: "Marin" }] },
  ],
  realtime: {
    models: [
      { id: "gpt-live-1.2", label: "GPT-Live 1.2", selectable: true },
      { id: "other", label: "Other", selectable: true },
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
  brains: [brain("deepseek", "ultrafast", "priority"), brain("glm")],
} as unknown as SettingsCapabilities;

const initial: VoiceSettings = {
  ...DEFAULT_VOICE_SETTINGS,
  persona_id: "sky",
  realtime: { provider: "openai", model: "gpt-live-1.2", voice: "alto" },
} as VoiceSettings;

/** A service that checks revisions as overseerd does, with replies the test can hold or replace. */
function service() {
  let record: DefaultSettingsRecord = { revision: 1, settings: initial };
  const requests: { expectedRevision: number; settings: VoiceSettings }[] = [];
  const savedChanges: string[] = [];
  let hold: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const replies: (() => DefaultsWriteResult | "drop" | "lost")[] = [];
  let readable = true;

  const commit = (request: (typeof requests)[number]): DefaultsWriteResult => {
    if (request.expectedRevision !== record.revision) return { kind: "conflict", current: record };
    record = { revision: record.revision + 1, settings: request.settings };
    return { kind: "saved", record };
  };
  const defaults = createVoiceDefaults({
    async read() {
      if (!readable) throw new Error("offline");
      return structuredClone(record);
    },
    async write(request) {
      requests.push(structuredClone(request));
      await hold?.promise;
      const reply = replies.shift()?.();
      if (reply === "drop") throw new Error("Request timed out");
      if (reply === "lost") {
        commit(request);
        throw new Error("Request timed out");
      }
      return structuredClone(reply ?? commit(request));
    },
    capabilities: () => capabilities,
    onSaved: ({ settings }) => savedChanges.push(settings.persona_id),
  });
  return {
    defaults,
    requests,
    replies,
    savedChanges,
    record: () => record,
    /** Another client saves these settings. */
    elsewhere(change: (settings: VoiceSettings) => VoiceSettings) {
      record = { revision: record.revision + 1, settings: change(record.settings) };
    },
    offline: (value = true) => void (readable = !value),
    hold() {
      hold = Promise.withResolvers();
      return () => {
        hold!.resolve();
        hold = undefined;
      };
    },
    /** Waits until the store has sent a request that is being held. */
    async sent(count: number) {
      while (requests.length < count) await Bun.sleep(0);
    },
    options: () =>
      Object.fromEntries(record.settings.operator.options.map(({ id, value }) => [id, value])),
  };
}

async function loaded() {
  const api = service();
  await api.defaults.refresh();
  return api;
}

const pacingOf = (api: ReturnType<typeof service>) =>
  api.record().settings.realtime.speech_eagerness;
const setPacing =
  (speech_eagerness: "low" | "high") =>
  (settings: VoiceSettings): VoiceSettings => ({
    ...settings,
    realtime: { ...settings.realtime, speech_eagerness },
  });

describe("saving a pick", () => {
  test("changes only its own field and leaves every other saved value alone", async () => {
    const api = await loaded();
    api.defaults.pick("pacing", "high");
    expect(api.defaults.view()!.fields).toEqual({ pacing: { state: "saving" } });
    expect(api.defaults.view()!.saved.settings).toEqual(initial);
    await api.defaults.settled();

    expect(api.requests).toEqual([{ expectedRevision: 1, settings: setPacing("high")(initial) }]);
    expect(api.defaults.view()).toMatchObject({ fields: {}, justSaved: true });

    // The provider's own default is stored as no choice, so it follows a later change to it.
    api.defaults.pick("pacing", "medium");
    await api.defaults.settled();
    expect(api.record().settings).toEqual(initial);
  });

  test("a persona with no choice of voices saves no voice", async () => {
    const api = await loaded();
    api.defaults.pick("persona", { persona: "marta", voice: undefined });
    await api.defaults.settled();
    expect(api.record().settings.persona_id).toBe("marta");
    expect(api.record().settings.realtime).not.toHaveProperty("voice");
    expect(api.savedChanges).toEqual(["marta"]);
  });

  test("picking what is already saved sends nothing", async () => {
    const api = await loaded();
    api.defaults.pick("persona", { persona: "sky", voice: "alto" });
    await api.defaults.settled();
    expect(api.requests).toHaveLength(0);
    expect(api.defaults.view()!.justSaved).toBe(false);
  });

  test("nothing is sent before the settings are known", async () => {
    const api = service();
    api.defaults.pick("pacing", "high");
    await api.defaults.settled();
    expect(api.requests).toHaveLength(0);
  });
});

describe("rapid changes", () => {
  test("writes run one at a time and only the last pick of a field follows the first", async () => {
    const api = await loaded();
    const release = api.hold();
    api.defaults.pick("pacing", "low");
    await api.sent(1);
    api.defaults.pick("pacing", "medium");
    api.defaults.pick("pacing", "high");
    api.defaults.pick("persona", { persona: "sky", voice: "bright" });
    expect(api.requests).toHaveLength(1);
    expect(api.defaults.view()!.picked.realtime).toMatchObject({
      speech_eagerness: "high",
      voice: "bright",
    });
    release();
    await api.defaults.settled();

    expect(api.requests.map(({ expectedRevision }) => expectedRevision)).toEqual([1, 2, 3]);
    expect(api.requests.map(({ settings }) => settings.realtime.speech_eagerness)).toEqual([
      "low",
      "high",
      "high",
    ]);
    expect(api.record().settings.realtime).toMatchObject({
      speech_eagerness: "high",
      voice: "bright",
    });
  });

  test("changing back while the first write is in flight still ends on the last pick", async () => {
    const api = await loaded();
    const release = api.hold();
    api.defaults.pick("pacing", "high");
    await api.sent(1);
    api.defaults.pick("pacing", "medium");
    release();
    await api.defaults.settled();
    expect(pacingOf(api)).toBeUndefined();
    expect(api.defaults.view()!.fields).toEqual({});
  });

  test("Brain picks made during a write keep each model's own effort and speed", async () => {
    const api = await loaded();
    const release = api.hold();
    api.defaults.pick("pacing", "high");
    await api.sent(1);
    api.defaults.pick("brain", { model: "deepseek", speed: "priority", effort: "max" });
    api.defaults.pick("brain", { model: "glm", speed: undefined, effort: "low" });
    release();
    await api.defaults.settled();
    expect(api.requests).toHaveLength(2);
    expect(api.options()).toMatchObject({
      brainModel: "glm",
      reasoningEffort: "low",
      "brainSpeed:deepseek": "priority",
      "brainEffort:deepseek": "max",
    });
  });
});

describe("changes from another client", () => {
  test("a stale revision keeps the other client's fields and saves this one", async () => {
    const api = await loaded();
    api.elsewhere((settings) => ({ ...settings, persona_id: "marta" }));
    api.defaults.pick("pacing", "high");
    await api.defaults.settled();
    expect(api.record()).toMatchObject({
      revision: 3,
      settings: { persona_id: "marta", realtime: { speech_eagerness: "high" } },
    });
    expect(api.defaults.view()!.fields).toEqual({});
  });

  test("the same field is not overwritten until the owner chooses to", async () => {
    const api = await loaded();
    api.elsewhere(setPacing("low"));
    api.defaults.pick("pacing", "high");
    await api.defaults.settled();
    expect(pacingOf(api)).toBe("low");
    expect(api.defaults.view()).toMatchObject({
      fields: { pacing: { state: "conflict" } },
      justSaved: false,
      picked: { realtime: { speech_eagerness: "high" } },
    });

    // Other fields still save, and carry the other client's value rather than the unsaved one.
    api.defaults.pick("persona", { persona: "sky", voice: "bright" });
    await api.defaults.settled();
    expect(api.record().settings.realtime).toMatchObject({
      voice: "bright",
      speech_eagerness: "low",
    });
    expect(api.defaults.view()!.fields).toEqual({ pacing: { state: "conflict" } });

    api.defaults.retry("pacing");
    await api.defaults.settled();
    expect(pacingOf(api)).toBe("high");
    expect(api.defaults.view()!.fields).toEqual({});
  });

  test("keeping the other client's value drops this one without a write", async () => {
    const api = await loaded();
    api.elsewhere(setPacing("low"));
    api.defaults.pick("pacing", "high");
    await api.defaults.settled();
    const sent = api.requests.length;
    api.defaults.discard("pacing");
    await api.defaults.settled();
    expect(api.requests).toHaveLength(sent);
    expect(api.defaults.view()!.picked.realtime.speech_eagerness).toBe("low");
  });

  test("retrying a failed pick does not replace a value saved elsewhere since", async () => {
    const api = await loaded();
    api.replies.push(() => "drop");
    api.defaults.pick("pacing", "high");
    await api.defaults.settled();
    expect(api.defaults.view()!.fields.pacing).toEqual({
      state: "failed",
      reason: "Request timed out",
    });
    api.elsewhere(setPacing("low"));
    api.defaults.retry("pacing");
    await api.defaults.settled();
    expect(pacingOf(api)).toBe("low");
    expect(api.defaults.view()!.fields.pacing).toEqual({ state: "conflict" });
  });

  test("a refresh shows them, and one that starts during a write waits for it", async () => {
    const api = await loaded();
    api.elsewhere((settings) => ({ ...settings, persona_id: "marta" }));
    await api.defaults.refresh();
    expect(api.defaults.view()!.saved.settings.persona_id).toBe("marta");
    expect(api.savedChanges).toEqual(["marta"]);

    const release = api.hold();
    api.defaults.pick("pacing", "high");
    await api.sent(1);
    const refreshed = api.defaults.refresh();
    release();
    expect((await refreshed).settings.realtime.speech_eagerness).toBe("high");
  });

  test("both clients picking the same value is not a conflict", async () => {
    const api = await loaded();
    api.elsewhere(setPacing("high"));
    api.defaults.pick("pacing", "high");
    await api.defaults.settled();
    expect(api.requests).toHaveLength(1);
    expect(api.defaults.view()!.fields).toEqual({});
  });

  test("gives up when the revision never settles", async () => {
    const api = await loaded();
    api.replies.push(
      ...Array.from({ length: 20 }, () => (): DefaultsWriteResult => {
        api.elsewhere((settings) => settings);
        return { kind: "conflict" };
      }),
    );
    api.defaults.pick("pacing", "high");
    await api.defaults.settled();
    expect(api.requests).toHaveLength(6);
    expect(api.defaults.view()!.fields.pacing!.state).toBe("failed");
  });
});

describe("failed saves", () => {
  test("a refused pick is never shown as saved, and leaves other fields working", async () => {
    const api = await loaded();
    api.replies.push(() => ({ kind: "refused", reason: "Voice is not available" }));
    api.defaults.pick("persona", { persona: "marta", voice: "nope" });
    api.defaults.pick("pacing", "high");
    await api.defaults.settled();
    expect(api.defaults.view()).toMatchObject({
      saved: { settings: { persona_id: "sky", realtime: { speech_eagerness: "high" } } },
      fields: { persona: { state: "failed", reason: "Voice is not available" } },
    });

    // Going back to the saved persona needs no write.
    const sent = api.requests.length;
    api.defaults.pick("persona", { persona: "sky", voice: "alto" });
    await api.defaults.settled();
    expect(api.requests).toHaveLength(sent);
    expect(api.defaults.view()!.fields).toEqual({});
  });

  test("a newer pick replaces one refused while it was in flight", async () => {
    const api = await loaded();
    const release = api.hold();
    api.replies.push(() => ({ kind: "refused", reason: "No" }));
    api.defaults.pick("pacing", "low");
    await api.sent(1);
    api.defaults.pick("pacing", "high");
    release();
    await api.defaults.settled();
    expect(pacingOf(api)).toBe("high");
    expect(api.defaults.view()!.fields).toEqual({});
  });

  test("a save whose reply was lost is recognized instead of reported as failed", async () => {
    const api = await loaded();
    api.replies.push(() => "lost");
    api.defaults.pick("pacing", "high");
    await api.defaults.settled();
    expect(api.requests).toHaveLength(1);
    expect(api.defaults.view()).toMatchObject({ fields: {}, justSaved: true });
  });

  test("this client's own lost save is not mistaken for another client's change", async () => {
    const api = await loaded();
    api.offline();
    api.replies.push(() => "lost");
    api.defaults.pick("pacing", "low");
    await api.defaults.settled();
    expect(api.defaults.view()!.fields.pacing!.state).toBe("unconfirmed");
    expect(api.defaults.view()!.saved.revision).toBe(1);

    api.offline(false);
    api.defaults.pick("pacing", "high");
    await api.defaults.settled();
    expect(pacingOf(api)).toBe("high");
    expect(api.defaults.view()!.fields).toEqual({});
  });

  test("undoing a pick with no answer writes, so the late request cannot win", async () => {
    const api = await loaded();
    api.replies.push(() => "drop");
    api.defaults.pick("pacing", "high");
    await api.defaults.settled();
    const late = api.requests[0]!;
    api.defaults.pick("pacing", "medium");
    await api.defaults.settled();
    expect(api.record()).toEqual({ revision: 2, settings: initial });
    expect(late.expectedRevision).toBeLessThan(api.record().revision);
  });

  test("retry sends the pick again", async () => {
    const api = await loaded();
    api.replies.push(() => "drop");
    api.defaults.pick("pacing", "high");
    await api.defaults.settled();
    api.defaults.retry("pacing");
    expect(api.defaults.view()!.fields.pacing).toEqual({ state: "saving" });
    await api.defaults.settled();
    expect(pacingOf(api)).toBe("high");
  });
});

describe("In this call and Next session", () => {
  const open = { sessionId: "s1", persona: { id: "sky", displayName: "Kate" }, voice: "bright" };

  test("an open conversation keeps its identity while the next session follows what is saved", async () => {
    const api = await loaded();
    const release = api.hold();
    api.defaults.pick("persona", { persona: "marta", voice: undefined });
    await api.sent(1);
    const during = settingsScope(api.defaults.view(), capabilities, open);
    expect(during.next).toMatchObject({ personaName: "Kate", voice: "Velvet Alto" });
    expect(during.unsaved).toEqual(["persona"]);

    release();
    await api.defaults.settled();
    expect(settingsScope(api.defaults.view(), capabilities, open)).toEqual({
      session: { sessionId: "s1", personaId: "sky", personaName: "Kate", voice: "Bright" },
      next: {
        personaId: "marta",
        personaName: "Marta",
        voice: "Marin",
        voiceModel: "GPT-Live 1.2",
        pacing: "Balanced",
        brain: "DEEPSEEK",
        brainSpeed: "ultrafast",
        effort: "low",
      },
      unsaved: [],
    });
  });

  test("a saved chat that does not report its voice is not given one", () => {
    const scope = settingsScope(undefined, capabilities, { ...open, voice: undefined });
    expect(scope.session!.voice).toBeUndefined();
    expect(scope.next).toBeUndefined();
  });

  test("the feed tells its listeners only about real changes", () => {
    let calls = 0;
    const stop = settingsScopeFeed.subscribe(() => calls++);
    const scope = settingsScope(undefined, capabilities, open);
    settingsScopeFeed.set(scope);
    settingsScopeFeed.set({ ...scope });
    expect(calls).toBe(1);
    expect(settingsScopeFeed.get()).toBe(scope);
    stop();
  });
});

test("an unrelated settings refresh cannot delay starting a new session", async () => {
  const pending = Promise.withResolvers<DefaultSettingsRecord>();
  const defaults = createVoiceDefaults({
    read: () => pending.promise,
    write: () => {
      throw new Error("unexpected write");
    },
    capabilities: () => capabilities,
  });
  const refresh = defaults.refresh();
  await defaults.settled();
  expect(defaults.view()).toBeUndefined();
  pending.resolve({ revision: 1, settings: initial });
  await refresh;
  expect(defaults.view()?.saved.settings).toEqual(initial);
});
