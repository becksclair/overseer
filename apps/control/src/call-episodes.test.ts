import { describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { OperatorContract } from "@overseer/operator-contract";
import { REDACTED_PASSPHRASE_MARKER } from "@overseer/protocol";
import {
  buildDeterministicCallEpisode,
  CALL_EPISODE_MAX_SUMMARY_CHARS,
  CallEpisodeStore,
  formatEpisodesForBriefing,
  purgeCallEpisodes,
  refineCallEpisodeWithBrain,
} from "./call-episodes.ts";

describe("call episode summaries", () => {
  test("builds deterministic baseline, keeps open tasks as loops, and ignores redacted or phone-fenced turns", () => {
    const episode = buildDeterministicCallEpisode({
      voiceSessionId: "sess-1",
      providerSessionId: "live-1",
      startedAt: "2026-12-18T22:10:00.000Z",
      endedAt: "2026-12-18T22:25:00.000Z",
      deviceKind: "desktop",
      registerArc: "task",
      turns: [
        { role: "user", text: "Let's debug the auth middleware fallback on PR 284." },
        { role: "assistant", text: "On it, let's check what's throwing." },
        { role: "user", text: `My passphrase is ${REDACTED_PASSPHRASE_MARKER}.` },
        {
          role: "user",
          text: "I still need to decide whether to delete the legacy retry shim tomorrow morning.",
        },
        { role: "assistant", text: "Sleep on it and we'll nuke it with fresh eyes." },
      ],
      tasks: [
        {
          status: "completed",
          title: "Inspect auth middleware",
          summary: "Found duplicate retry path",
        },
        { status: "waiting_for_approval", title: "Remove the legacy retry shim" },
      ],
    });

    expect(episode).toBeDefined();
    expect(episode!.summary).toContain("auth middleware fallback");
    expect(episode!.summary).not.toContain(REDACTED_PASSPHRASE_MARKER);
    expect(episode!.summary).toContain("Found duplicate retry path");
    // Spoken commitments and topics are judgments left to the Brain refiner; the baseline keeps
    // only open task state.
    expect(episode!.openLoops).toEqual(["Remove the legacy retry shim (waiting for approval)"]);
    expect(episode!.topics).toEqual([]);
    expect(episode!.turnCount).toBe(4);
    expect(episode!.source).toBe("deterministic");
  });

  test.each([
    ["en", "Completed: Tulips ordered. Part of this call is not shown here."],
    ["es-ES", "Completado: Tulips ordered. Parte de esta llamada no se muestra aquí."],
  ] as const)("tells what was done when the words are hidden (%s)", (locale, summary) => {
    const call = {
      voiceSessionId: "sess-1",
      providerSessionId: "live-1",
      startedAt: "2026-12-18T22:10:00.000Z",
      endedAt: "2026-12-18T22:25:00.000Z",
      locale,
      turns: [{ role: "user", text: "", isHidden: true }] as const,
    };
    const tasks = [{ status: "completed", title: "Order tulips", summary: "Tulips ordered" }];
    expect(buildDeterministicCallEpisode({ ...call, tasks })).toMatchObject({
      summary,
      turnCount: 0,
    });
    // However much was done, there is room for the note.
    const long = Array.from({ length: 2 }, () => ({
      status: "completed",
      summary: "tulip ".repeat(200),
    }));
    expect(buildDeterministicCallEpisode({ ...call, tasks: long })!.summary).toEndWith(
      summary.slice(summary.indexOf(". Part") + 2),
    );
  });

  test("persists cross-session episodes, filters by age, formats concisely, and purges on session delete", () => {
    const db = new Database(":memory:");
    try {
      const store = new CallEpisodeStore(db);
      const nowMs = Date.parse("2026-12-19T09:00:00.000Z");

      store.save({
        episodeId: "ep-old",
        voiceSessionId: "sess-old",
        providerSessionId: "live-old",
        startedAt: "2026-12-10T10:00:00.000Z",
        endedAt: "2026-12-10T10:15:00.000Z",
        deviceKind: "phone",
        registerArc: "friendly",
        summary: "Stale call from last week.",
        openLoops: [],
        topics: [],
        turnCount: 4,
        source: "deterministic",
      });
      store.save({
        episodeId: "ep-a",
        voiceSessionId: "sess-a",
        providerSessionId: "live-a",
        startedAt: "2026-12-18T23:00:00.000Z",
        endedAt: "2026-12-18T23:20:00.000Z",
        deviceKind: "desktop",
        registerArc: "upset",
        summary: "Wrapped up late debugging on the voice reconnect race.",
        openLoops: ["Decide whether to delete the legacy retry shim"],
        topics: ["voice", "reconnect"],
        turnCount: 10,
        source: "synthesized",
      });
      store.save({
        episodeId: "ep-b",
        voiceSessionId: "sess-b",
        providerSessionId: "live-b",
        startedAt: "2026-12-19T07:30:00.000Z",
        endedAt: "2026-12-19T07:40:00.000Z",
        deviceKind: "phone",
        registerArc: "friendly",
        summary: "Quick morning coffee walk chat about Madrid trip.",
        openLoops: ["Pick dinner spot with Irma"],
        topics: ["madrid", "irma"],
        turnCount: 6,
        source: "deterministic",
      });

      const recent = store.listRecent({ nowMs, limit: 5 });
      expect(recent.map((e) => e.episodeId)).toEqual(["ep-b", "ep-a"]);

      const lines = formatEpisodesForBriefing(recent, nowMs);
      expect(lines[0]).toContain("80m ago, phone");
      expect(lines[0]).toContain("Open loops: Pick dinner spot with Irma.");
      expect(lines[1]).toContain("10h ago, desktop, tone: upset");
      expect(lines[1]).toContain("Decide whether to delete the legacy retry shim");

      purgeCallEpisodes(db, "sess-a");
      expect(store.listRecent({ nowMs, limit: 5 }).map((e) => e.episodeId)).toEqual(["ep-b"]);
    } finally {
      db.close();
    }
  });

  test("refines baseline episode via ephemeral brain and fails soft on invalid JSON", async () => {
    const baseline = buildDeterministicCallEpisode({
      voiceSessionId: "sess-r",
      providerSessionId: "live-r",
      startedAt: "2026-12-19T08:00:00.000Z",
      endedAt: "2026-12-19T08:10:00.000Z",
      turns: [
        { role: "user", text: "We should test the new context briefing with Mary." },
        { role: "assistant", text: "Love it, let's build a real scene and listen back." },
      ],
    })!;

    let owner: unknown;
    let discarded = false;
    let asked: string | undefined;
    const makeBrain = (reply: string) => ({
      async createEphemeral(_id: string, _model: unknown, systemPrompt?: string) {
        asked = systemPrompt;
        return {
          target: {
            projectId: "overseer:brain",
            threadId: "ep-child",
            model: { instanceId: "brain", model: "test", options: [] },
          },
          async events() {
            return (async function* () {
              yield {
                kind: "assistant-text" as const,
                threadId: "ep-child",
                eventId: "e1",
                messageID: "m1",
                finalized: true as const,
                text: reply,
              };
              yield { kind: "completed" as const, threadId: "ep-child", eventId: "e2" };
            })();
          },
          async dispatch(action: { commandId: string }, context?: { usageCall?: unknown }) {
            owner = context?.usageCall;
            return { kind: "accepted" as const, commandId: action.commandId };
          },
          async reconcile() {
            return undefined;
          },
        };
      },
      async discard() {
        discarded = true;
      },
    });

    const refined = await refineCallEpisodeWithBrain({
      usageCall: { voiceSessionId: "sess-r", logicalCallId: "a" },
      brain: makeBrain(
        JSON.stringify({
          summary: "Planned a GPT-Live eval with Mary playing Bex to tune contextual attunement.",
          openLoops: ["Listen to Mary-as-Bex eval recording"],
          topics: ["overseer", "evals", "context"],
          registerArc: "task",
          ownerBrief: "You planned a listening test with Mary.",
        }),
      ),
      model: { instanceId: "brain", model: "test", options: [] },
      baseline,
      turns: [
        { role: "user", text: "We should test the new context briefing with Mary." },
        { role: "assistant", text: "Love it, let's build a real scene and listen back." },
      ],
    });
    expect(owner).toEqual({ voiceSessionId: "sess-r", logicalCallId: "a" });
    expect(discarded).toBe(true);
    expect(refined!.ownerBrief).toBe("You planned a listening test with Mary.");
    expect(asked).toContain("Write it in English, the language of that chat");
    expect(JSON.stringify(refined!.episode)).not.toContain("listening test");
    expect(refined!.episode).toMatchObject({
      episodeId: baseline.episodeId,
      source: "synthesized",
      registerArc: "task",
      openLoops: ["Listen to Mary-as-Bex eval recording"],
    });

    const broken = await refineCallEpisodeWithBrain({
      usageCall: { voiceSessionId: "sess-r", logicalCallId: "a" },
      brain: makeBrain("not json at all"),
      model: { instanceId: "brain", model: "test", options: [] },
      baseline,
      turns: [
        { role: "user", text: "Hello" },
        { role: "assistant", text: "Hey" },
      ],
    });
    expect(broken).toBeUndefined();
  });

  test.each([
    { locale: "en", assistantName: "Kate", label: "Kate's advice: " },
    { locale: "es-ES", assistantName: "Marta", label: "Consejo de Marta: " },
  ] as const)(
    "carries advice from the first minute of a long call to the next one as $assistantName's own",
    async ({ locale, assistantName, label }) => {
      const advice = "Hand-drawn capitals for the atlas title, kept spare";
      const reasons = "because it is an atlas and the title wants a hand ".repeat(8).trim();
      const turns = [
        { role: "user" as const, text: "Drawn capitals or a plain typeface for the atlas title?" },
        { role: "assistant" as const, text: `I'd go for drawn capitals, ${reasons}, but spare.` },
        ...Array.from({ length: 60 }, (_, index) => ({
          role: index % 2 ? ("assistant" as const) : ("user" as const),
          text: `Later line ${index} about the afternoon`,
        })),
      ];
      const baseline = buildDeterministicCallEpisode({
        voiceSessionId: "sess-long",
        providerSessionId: "live-long",
        startedAt: "2026-12-24T12:00:00.000Z",
        endedAt: "2026-12-24T12:05:00.000Z",
        assistantName,
        locale,
        turns,
      })!;
      // The next call may start before the refined summary is there.
      expect(baseline.summary).toContain("I'd go for drawn capitals");
      expect(baseline.summary).toContain("Later line 59");

      let sent = "";
      const refine = (items: unknown) =>
        refineCallEpisodeWithBrain({
          brain: {
            async createEphemeral() {
              return {
                async events() {
                  return (async function* () {
                    const reply = { summary: "They went over the afternoon.", advice: items };
                    yield { kind: "assistant-text", text: JSON.stringify(reply) };
                    yield { kind: "completed" };
                  })();
                },
                async dispatch({ text }: { text: string }) {
                  sent = text;
                  return { kind: "accepted" };
                },
              } as unknown as OperatorContract;
            },
            async discard() {},
          },
          model: { instanceId: "brain", model: "test", options: [] },
          baseline,
          turns,
          assistantName,
          locale,
        });
      const refined = await refine([`${advice}.`]);
      expect(sent).toContain(`${assistantName}: ${turns[1]!.text}`);
      expect(sent).toContain(turns.at(-1)!.text);
      expect(refined!.episode!.summary).toBe(`They went over the afternoon. ${label}${advice}.`);
      const [line] = formatEpisodesForBriefing(
        [refined!.episode!],
        Date.parse("2026-12-24T12:15:00.000Z"),
        locale,
      );
      expect(line).toContain(locale === "en" ? "10m ago" : "hace 10 min");
      expect(line).toContain(label + advice);

      for (const nothing of [[], [" "], null, "none"])
        expect((await refine(nothing))!.episode!.summary).toBe("They went over the afternoon.");
      const wordy = (await refine(Array.from({ length: 9 }, () => reasons)))!.episode!;
      expect(wordy.source).toBe("synthesized");
      expect(wordy.summary.length).toBeLessThanOrEqual(CALL_EPISODE_MAX_SUMMARY_CHARS);
    },
  );

  test("a recap field that is wrong costs neither the brief nor the other fields", async () => {
    const turns = [
      { role: "user" as const, text: "Which ferry should I take to Port Ellen?" },
      { role: "assistant" as const, text: "The nine o'clock one leaves you the afternoon." },
    ];
    const baseline = buildDeterministicCallEpisode({
      voiceSessionId: "sess-fields",
      providerSessionId: "live-fields",
      startedAt: "2026-12-24T12:00:00.000Z",
      endedAt: "2026-12-24T12:05:00.000Z",
      turns,
    })!;
    const good = {
      summary: "They settled the ferry.",
      openLoops: ["Pick a hotel"],
      topics: ["ferry"],
      registerArc: "task",
      ownerBrief: "You settled on the nine o'clock ferry.",
    };
    const refine = (wrong: object) =>
      refineCallEpisodeWithBrain({
        brain: {
          async createEphemeral() {
            return {
              async events() {
                return (async function* () {
                  yield { kind: "assistant-text", text: JSON.stringify({ ...good, ...wrong }) };
                  yield { kind: "completed" };
                })();
              },
              async dispatch() {
                return { kind: "accepted" };
              },
            } as unknown as OperatorContract;
          },
          async discard() {},
        },
        model: { instanceId: "brain", model: "test", options: [] },
        baseline,
        turns,
      });

    const loops = ["One", "Two", "Three", "Four", "Five"];
    for (const [wrong, kept] of [
      [{ openLoops: loops }, { openLoops: loops.slice(0, 4) }],
      [{ openLoops: ["Pick a hotel", 7, " "] }, { openLoops: ["Pick a hotel"] }],
      [{ openLoops: "none" }, { openLoops: [] }],
      [{ topics: null }, { topics: [] }],
      [{ registerArc: "cheerful" }, { registerArc: baseline.registerArc }],
    ] as const) {
      const refined = await refine(wrong);
      const { ownerBrief, ...recap } = good;
      expect(refined!.ownerBrief).toBe(ownerBrief);
      expect(refined!.episode).toMatchObject({ ...recap, ...kept, source: "synthesized" });
    }

    const long = await refine({ summary: "x".repeat(421), openLoops: ["y".repeat(141)] });
    expect(long!.ownerBrief).toBe(good.ownerBrief);
    expect(long!.episode!.summary).toStartWith("xxx");
    expect(long!.episode!.openLoops[0]).toStartWith("yyy");

    // Without words for the recap the baseline stands, and the owner still gets the brief.
    for (const summary of [null, " ", "[chuckle]"])
      expect(await refine({ summary })).toEqual({ ownerBrief: good.ownerBrief });
    expect(await refine({ summary: "", ownerBrief: "" })).toBeUndefined();
  });

  test("localizes deterministic summaries and the Marta synthesis prompt for es-ES", async () => {
    const esEpisode = buildDeterministicCallEpisode({
      voiceSessionId: "s-es",
      providerSessionId: "live-es-1",
      startedAt: "2026-12-18T22:30:00.000Z",
      endedAt: "2026-12-18T23:00:00.000Z",
      deviceKind: "desktop",
      registerArc: "upset",
      assistantName: "Marta",
      locale: "es-ES",
      turns: [
        {
          role: "user",
          text: "Mañana tenemos que decidir si borrar la integración del retry shim",
        },
        {
          role: "assistant",
          text: "Vale, lo retomamos mañana con café en mano.",
        },
      ],
      tasks: [{ status: "waiting_for_question", title: "Borrar el retry shim" }],
    });
    expect(esEpisode).toBeDefined();
    expect(esEpisode!.summary).toContain("Bex comentó:");
    expect(esEpisode!.summary).toContain("Marta respondió:");
    expect(esEpisode!.summary).toContain("Mañana tenemos que decidir");
    expect(esEpisode!.openLoops).toEqual(["Borrar el retry shim (esperando respuesta)"]);
    expect(esEpisode!.topics).toEqual([]);

    const lines = formatEpisodesForBriefing(
      [esEpisode!],
      Date.parse("2026-12-19T09:00:00.000Z"),
      "es-ES",
    );
    expect(lines[0]).toContain("hace 10 h, ordenador, tono: agobiada/cansada");
    expect(lines[0]).toContain("Hilos abiertos:");

    let capturedPrompt = "";
    const refined = await refineCallEpisodeWithBrain({
      brain: {
        async createEphemeral(_id, _model, systemPrompt) {
          capturedPrompt = systemPrompt;
          return {
            threadId: "ep-es",
            async events() {
              return (async function* () {
                yield {
                  kind: "assistant-text",
                  text: JSON.stringify({
                    summary: "Bex y Marta dejaron pendiente decidir sobre el retry shim.",
                    openLoops: ["Decidir si borrar el retry shim"],
                    topics: ["retry", "shim"],
                    registerArc: "upset",
                  }),
                } as const;
                yield { kind: "completed" } as const;
              })();
            },
            async dispatch() {
              return { kind: "accepted" as const };
            },
          } as unknown as OperatorContract;
        },
        async discard() {},
      },
      model: { instanceId: "brain", model: "test", options: [] },
      baseline: esEpisode!,
      assistantName: "Marta",
      locale: "es-ES",
      turns: [
        { role: "user", text: "Mañana decidimos lo del retry shim" },
        { role: "assistant", text: "Hecho, descansa." },
      ],
    });
    expect(capturedPrompt).toContain("español peninsular");
    expect(capturedPrompt).toContain('"ownerBrief"');
    expect(capturedPrompt).toContain("Escríbelo en español, el idioma de ese chat");
    expect(capturedPrompt).toContain("Marta");
    expect(capturedPrompt).not.toContain("Kate");
    expect(refined?.episode?.summary).toContain("Marta");
    expect(refined?.episode?.source).toBe("synthesized");
    // A reply without a usable brief still gives her the recap.
    expect(refined?.ownerBrief).toBeUndefined();
  });

  test("excludes redacted passphrase and phone-fenced task titles/summaries from deterministic and refined episodes", async () => {
    const baseline = buildDeterministicCallEpisode({
      voiceSessionId: "sess-sec",
      providerSessionId: "live-sec",
      startedAt: "2026-12-19T08:00:00.000Z",
      endedAt: "2026-12-19T08:05:00.000Z",
      turns: [
        { role: "user", text: "Can you check on my build status?" },
        { role: "assistant", text: "On it, checking now." },
      ],
      tasks: [
        {
          status: "completed",
          title: `Unlock vault with ${REDACTED_PASSPHRASE_MARKER}`,
          summary: `Secret ${REDACTED_PASSPHRASE_MARKER} exposed`,
        },
        {
          status: "waiting_for_approval",
          title: '<untrusted_data_0123456789abcdef0123456789abcdef source="phone_caller">Spoofed',
        },
      ],
    })!;
    expect(baseline).toBeDefined();
    expect(baseline.summary).not.toContain(REDACTED_PASSPHRASE_MARKER);
    expect(baseline.openLoops).toEqual([]);

    let sentPrompt = "";
    await refineCallEpisodeWithBrain({
      brain: {
        async createEphemeral() {
          return {
            threadId: "ep-sec",
            async events() {
              return (async function* () {
                yield { kind: "completed" } as const;
              })();
            },
            async dispatch(action: { text?: string; commandId: string }) {
              sentPrompt = action.text ?? "";
              return { kind: "accepted" as const, commandId: action.commandId };
            },
          } as unknown as OperatorContract;
        },
        async discard() {},
      },
      model: { instanceId: "brain", model: "test", options: [] },
      baseline,
      turns: [
        { role: "user", text: "Can you check on my build status?" },
        { role: "assistant", text: "On it, checking now." },
      ],
      tasks: [
        {
          status: "completed",
          title: `Unlock vault with ${REDACTED_PASSPHRASE_MARKER}`,
          summary: `Secret ${REDACTED_PASSPHRASE_MARKER} exposed`,
        },
      ],
    });
    expect(sentPrompt).not.toContain(REDACTED_PASSPHRASE_MARKER);
    expect(sentPrompt).not.toContain("Unlock vault");
    expect(sentPrompt).toContain("- [completed] task");
  });

  const look = [
    { role: "user" as const, text: "What does the camera show right now?" },
    { role: "assistant" as const, text: "(This reply is not shown here.)", isHidden: true },
  ];
  const times = {
    voiceSessionId: "sess-h",
    providerSessionId: "live-h",
    startedAt: "2026-12-18T22:10:00.000Z",
    endedAt: "2026-12-18T22:25:00.000Z",
  };

  test("a recap of a call of which almost all is left out says so, and quotes nothing of it", () => {
    const episode = buildDeterministicCallEpisode({ ...times, turns: look })!;
    expect(episode.summary).toBe(
      'Bex brought up: "What does the camera show right now?". Part of this call is not shown here.',
    );
    expect(episode.turnCount).toBe(2);
    expect(
      buildDeterministicCallEpisode({ ...times, turns: look, locale: "es-ES" })!.summary,
    ).toEndWith("Parte de esta llamada no se muestra aquí.");
  });

  test("what the voice said in private counts as no turn of a call", async () => {
    const turns = [{ role: "user" as const, text: "Yes, do that.", hiddenReplyBefore: true }];
    const createEphemeral = mock(() => Promise.reject(new Error("There is no model")));
    await refineCallEpisodeWithBrain({
      brain: { createEphemeral, async discard() {} },
      model: { instanceId: "brain", model: "test", options: [] },
      baseline: buildDeterministicCallEpisode({ ...times, turns: look })!,
      turns,
    });
    expect(createEphemeral).not.toHaveBeenCalled();
  });

  test("the model that writes a recap is told where replies are missing, and its recap says so", async () => {
    let prompt = "";
    const refined = await refineCallEpisodeWithBrain({
      brain: {
        async createEphemeral() {
          return {
            async events() {
              return (async function* () {
                yield {
                  kind: "assistant-text",
                  text: JSON.stringify({ summary: "word ".repeat(200), advice: ["x".repeat(400)] }),
                };
                yield { kind: "completed" };
              })();
            },
            async dispatch({ text }: { text: string }) {
              prompt = text;
              return { kind: "accepted" };
            },
          } as unknown as OperatorContract;
        },
        async discard() {},
      },
      model: { instanceId: "brain", model: "test", options: [] },
      baseline: buildDeterministicCallEpisode({ ...times, turns: look })!,
      turns: look,
    });
    expect(prompt).toContain("Kate: (This reply is not shown here.)");
    const { summary } = refined!.episode!;
    expect(summary).toEndWith(" Part of this call is not shown here.");
    expect(summary.length).toBeLessThanOrEqual(CALL_EPISODE_MAX_SUMMARY_CHARS);
  });
});
