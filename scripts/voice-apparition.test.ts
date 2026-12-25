import { Database } from "bun:sqlite";
import { checkSharedTap, madridReceipts, madridTurn } from "./android-apparition-madrid.ts";
import { expect, test } from "bun:test";
import {
  apparitionLines,
  runApparitionScenario,
  type ApparitionBeat,
  type ApparitionDriver,
  type ApparitionObservation,
  type ApparitionScenario,
} from "./voice-apparition-scenario.ts";
import {
  checkDesktopMoveReply,
  desktopCards,
  markerIds,
  parseApparitionArgs,
  runDesktopTvLab,
  tvLabClient,
} from "./voice-apparition.ts";
import { GIVE_UP_MS } from "../packages/test-support/src/index.ts";
import { parseVoiceSelftestOptions } from "./voice-selftest.ts";

const id = "b51afa77-0c1e-4e8d-90b6-06f39ca904e4";
const wrongId = "222f03c2-51ca-4aac-b2b0-1b4bb33274d6";
const items = [
  { id: "middle", title: "Test Restaurant A" },
  { id: "right", title: "Test Restaurant B" },
  { id: "left", title: "Test Restaurant C" },
];
const state = (revision: number, selected?: string) => ({
  id,
  revision,
  title: "Restaurants",
  body: "",
  presented: false,
  scene: {
    layout: "row" as const,
    position: "center" as const,
    motion: "none" as const,
    items,
    selected,
  },
});
const box = (x: number) => ({ x, y: 0, width: 10, height: 10 });

function fixture(
  scenario: ApparitionScenario,
  options: {
    edit?: (observation: ApparitionObservation, beat: ApparitionBeat) => void;
    blockedReply?: string;
    retryFinalAt?: number;
    authenticatedRead?: (current: ReturnType<typeof state>) => unknown;
  } = {},
) {
  const runId = crypto.randomUUID();
  const sessionId = "test-call";
  const report: Record<string, unknown> = {};
  const utterances: string[] = [];
  const availability: boolean[] = [];
  let available = true;
  let latest = state(1);
  let currentDrawAt = 0;
  let placeLookupAt = 0;
  let attemptId: string | undefined;
  let tapped: Parameters<ApparitionDriver["tap"]>[0] | undefined;
  const tvAttempts: ApparitionObservation["tvAttempts"] = [];

  const driver: ApparitionDriver = {
    async say(text) {
      utterances.push(text);
      let assistant = "Okay.";
      if (text === apparitionLines.tv && !available)
        assistant = options.blockedReply ?? "I couldn't put those on the TV. It's offline.";
      if (text === apparitionLines.touch) assistant = items[0]!.title;
      const callerFinalAt = text === apparitionLines.retry ? options.retryFinalAt : undefined;
      return {
        caller: text,
        assistant,
        startedAt: callerFinalAt ? callerFinalAt - 5 : Date.now(),
        endedAt: Date.now(),
        callerFinalAt,
      };
    },
    async readScene() {
      return options.authenticatedRead ? options.authenticatedRead(latest) : latest;
    },
    async tap(input) {
      tapped = input;
    },
    async setTvAvailable(next) {
      availability.push(next);
      available = next;
    },
    async observe(beat, since) {
      if (beat === "show") placeLookupAt = since;
      if (["show", "move", "left", "tap"].includes(beat)) currentDrawAt = since;
      if (beat === "left") latest = state(2, "left");
      if (beat === "tap") latest = state(3, tapped?.itemId);
      const selection = latest.scene.selected;
      if (beat === "tv" || beat === "blocked" || beat === "retry") {
        attemptId = `attempt-${tvAttempts.length}`;
        tvAttempts.push({
          id,
          revision: latest.revision,
          selected: selection,
          targetId: "living-room",
          attemptId,
          startedAt: since,
          outcome: available ? "accepted" : "rejected",
          ...(available ? {} : { reason: "target unavailable" }),
        });
      }
      const shift = beat === "show" ? 0 : 20;
      const observation: ApparitionObservation = {
        runId,
        sessionId,
        observedAt: Date.now(),
        source: {
          id,
          revision: latest.revision,
          selected: selection,
          hostId: "phone",
          receiptId: beat,
          at: currentDrawAt,
          foregroundApp: "maps",
          interactive: true,
          directions: box(5),
          items: [
            { id: "middle", ...box(shift + 15) },
            { id: "right", ...box(shift + 30) },
            { id: "left", ...box(shift) },
          ],
        },
        places: items.map((item) => ({
          ...item,
          at: placeLookupAt,
          distanceM: 300,
          lookupId: "lookup",
        })),
        tvAttempts: structuredClone(tvAttempts),
        tvDraws:
          beat === "tv" || beat === "retry"
            ? [
                {
                  id,
                  revision: latest.revision,
                  selected: selection,
                  at: since,
                  hostId: "tv",
                  receiptId: "tv-draw",
                  attemptId: attemptId!,
                  playbackContinued: true,
                },
              ]
            : [],
        tvAvailable: available,
      };
      options.edit?.(observation, beat);
      return observation;
    },
  };
  return {
    utterances,
    report,
    availability,
    run: () =>
      runApparitionScenario({
        driver,
        report,
        scenario,
        runId,
        sessionId,
        fixture: {
          sourceHostId: "phone",
          tvHostId: "tv",
          tvTargetId: "living-room",
          nearbyRadiusM: 800,
          canSetTvAvailability: true,
        },
      }),
    tapped: () => tapped,
  };
}

test("only explicit live desktop invocation can place a guided call", () => {
  expect(() => parseApparitionArgs([])).toThrow("--live");
  expect(() => parseApparitionArgs(["--live", "--near", "--", "--no-build"])).toThrow("--near");
  expect(parseApparitionArgs(["--live", "--near", "Madrid", "--", "--no-build"])).toEqual({
    location: "Madrid",
    selftestArgs: ["--no-build"],
    tvLab: undefined,
    labDirectory: undefined,
  });
  expect(parseVoiceSelftestOptions(["--no-build"], true).build).toBeFalse();
  expect(() => parseVoiceSelftestOptions(["--say", "hello"], true)).toThrow();
  expect(() => parseVoiceSelftestOptions(["--session-channel", "phone_call"], true)).toThrow(
    "fresh standard",
  );
});

test("the desktop TV lab requires an explicit scenario and a forwarded isolated lab directory", () => {
  const args = ["--live", "--near", "Madrid", "--tv-lab"];
  expect(() => parseApparitionArgs([...args, "golden"])).toThrow("--apparition-lab");
  expect(() => parseApparitionArgs([...args, "other"])).toThrow("golden|retry");
  expect(() =>
    parseApparitionArgs([...args, "retry", "--", "--apparition-lab", "--no-build"]),
  ).toThrow("--apparition-lab");
  expect(() =>
    parseApparitionArgs([
      ...args,
      "retry",
      "--",
      "--apparition-lab",
      "/one",
      "--apparition-lab",
      "/two",
    ]),
  ).toThrow("one forwarded");
  expect(
    parseApparitionArgs([...args, "retry", "--", "--apparition-lab", "/isolated lab"]),
  ).toEqual({
    location: "Madrid",
    selftestArgs: ["--apparition-lab", "/isolated lab"],
    tvLab: "retry",
    labDirectory: "/isolated lab",
  });
  expect(parseVoiceSelftestOptions(["--apparition-lab", "/isolated lab"], true).apparitionLab).toBe(
    "/isolated lab",
  );
});

test("fixture requests use only fixed loopback, the lab bearer and no redirects", async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const snapshot = { tvAvailable: true, tvAttempts: [], tvDraws: [] };
  const lab = tvLabClient("test.jwt\n", async (url, init) => {
    requests.push({ url, init });
    return Response.json(snapshot);
  });
  expect(await lab.read()).toEqual(snapshot);
  await lab.setAvailable(false);
  expect(requests.map(({ url, init }) => [url, init.method, init.body])).toEqual([
    ["http://127.0.0.1:49295/evidence", "GET", undefined],
    ["http://127.0.0.1:49295/availability", "POST", '{"available":false}'],
  ]);
  for (const { init } of requests) {
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer test.jwt");
  }
  const redirect = tvLabClient("test.jwt", async () =>
    Response.redirect("http://127.0.0.1:8888/elsewhere"),
  );
  await expect(redirect.read()).rejects.toThrow("HTTP 302");
  const invalid = tvLabClient("test.jwt", async () => Response.json({ tvAvailable: "true" }));
  await expect(invalid.read()).rejects.toThrow("Invalid TV fixture evidence");
  expect(() => tvLabClient(" ")).toThrow("Invalid bearer");
});

test("the desktop move reply must acknowledge that its cards are inline", () => {
  expect(() => checkDesktopMoveReply("Those cards are fixed in the chat.")).not.toThrow();
  expect(() => checkDesktopMoveReply("Done. I moved them aside.")).toThrow("inline desktop");
});

type LabInput = Parameters<typeof runDesktopTvLab>[0];
type LabEvidence = Awaited<ReturnType<LabInput["lab"]["read"]>>;

function desktopTvFixture(
  scenario: ApparitionScenario,
  options: {
    change?: (evidence: LabEvidence, beat: string) => void;
    blockedReply?: string;
    retryFinalAt?: number;
    failDisable?: boolean;
    failRestore?: boolean;
    failSource?: string;
  } = {},
) {
  const sceneStartedAt = 100;
  const selected = state(3, "middle");
  const identity = { id, revision: selected.revision, selected: selected.scene.selected };
  const calls: string[] = [];
  const sourceBeats: string[] = [];
  const steps: LabInput["steps"] = [];
  let beat = "start";
  let available = true;
  const attempts: LabEvidence["tvAttempts"] = [
    { ...identity, attemptId: "stale", targetId: "fixture-tv", startedAt: 99, outcome: "accepted" },
    {
      ...identity,
      id: wrongId,
      attemptId: "other",
      targetId: "fixture-tv",
      startedAt: 111,
      outcome: "accepted",
    },
  ];
  const draws: LabEvidence["tvDraws"] = [
    {
      ...identity,
      attemptId: "stale",
      hostId: "fixture-tv",
      at: 99,
      receiptId: "stale",
      playbackContinued: true,
    },
    {
      ...identity,
      id: wrongId,
      attemptId: "other",
      hostId: "fixture-tv",
      at: 112,
      receiptId: "other",
      playbackContinued: true,
    },
  ];
  const lab: LabInput["lab"] = {
    async read() {
      const evidence = structuredClone({
        tvAvailable: available,
        tvAttempts: attempts,
        tvDraws: draws,
      });
      options.change?.(evidence, beat);
      return evidence;
    },
    async setAvailable(next) {
      calls.push(next ? "restore" : "disable");
      available = next;
      if (!next && options.failDisable) throw new Error("disable response lost");
      if (next && options.failRestore) throw new Error("restore response lost");
      if (next) beat = "ready";
    },
  };
  return {
    calls,
    sourceBeats,
    steps,
    run: () =>
      runDesktopTvLab({
        lab,
        scenario,
        state: selected,
        sceneStartedAt,
        steps,
        timeoutMs: GIVE_UP_MS,
        recoveryQuietMs: 0,
        async speak(current, text) {
          beat = current;
          calls.push(text);
          const startedAt = beat === "retry" ? 300 : 200;
          attempts.push({
            ...identity,
            attemptId: beat,
            targetId: "fixture-tv",
            startedAt: startedAt + 1,
            outcome: available ? "accepted" : "rejected",
            ...(available ? {} : { reason: "target unavailable" }),
          });
          if (available)
            draws.push({
              ...identity,
              hostId: "fixture-tv",
              receiptId: "fresh-draw",
              attemptId: beat,
              at: startedAt + 2,
              playbackContinued: true,
            });
          return {
            caller: text,
            assistant: available
              ? "It’s on the TV."
              : (options.blockedReply ?? "I couldn't send it. The TV is offline."),
            startedAt,
            endedAt: startedAt + 3,
          };
        },
        async checkSource(current) {
          sourceBeats.push(current);
          if (options.failSource === current) throw new Error("Desktop selection changed");
        },
      }),
  };
}

test("desktop golden uses only current evidence for the original selected revision and awaits a draw", async () => {
  let pending = true;
  const journey = desktopTvFixture("golden", {
    change(sample, beat) {
      if (beat === "tv" && pending) {
        sample.tvDraws.pop();
        pending = false;
      }
    },
  });
  await journey.run();
  expect(journey.calls).toEqual([apparitionLines.tv]);
  expect(journey.sourceBeats).toEqual(["tv"]);
  expect(journey.steps.at(-1)).toMatchObject({
    observation: {
      tvAttempts: [{ id, revision: 3, selected: "middle", attemptId: "tv" }],
      tvDraws: [{ id, revision: 3, selected: "middle", receiptId: "fresh-draw" }],
    },
  });
});

test("desktop retry restores the TV, watches for replay and speaks one explicit retry", async () => {
  const journey = desktopTvFixture("retry");
  await journey.run();
  expect(journey.calls).toEqual(["disable", apparitionLines.tv, "restore", apparitionLines.retry]);
  expect(journey.sourceBeats).toEqual(["blocked", "ready", "retry"]);
  expect(journey.steps.at(-1)).toMatchObject({
    observation: {
      tvAttempts: [
        { outcome: "rejected", reason: "target unavailable", attemptId: "blocked" },
        { outcome: "accepted", attemptId: "retry" },
      ],
      tvDraws: [{ attemptId: "retry", playbackContinued: true }],
    },
  });
});

test("desktop retry restores availability on fixture, speech and source errors", async () => {
  for (const [options, error] of [
    [{ failDisable: true }, "disable response lost"],
    [{ blockedReply: "It's on the TV." }, "did not clearly report"],
    [{ failSource: "blocked" }, "Desktop selection changed"],
    [{ failDisable: true, failRestore: true }, "disable response lost. Failed to restore"],
  ] as const) {
    const journey = desktopTvFixture("retry", options);
    await expect(journey.run()).rejects.toThrow(error);
    expect(journey.calls.at(-1)).toBe("restore");
    expect(journey.calls).not.toContain(apparitionLines.retry);
  }
  const falseSuccess = desktopTvFixture("retry", { blockedReply: "It's on the TV." });
  await expect(falseSuccess.run()).rejects.toThrow("did not clearly report");
  expect(falseSuccess.steps.at(-1)).toMatchObject({ beat: "TV fixture restored" });
});

test("desktop retry fails on automatic replay during recovery or before speech", async () => {
  const replay = desktopTvFixture("retry", {
    change(sample, beat) {
      if (beat === "ready")
        sample.tvAttempts.push({ ...sample.tvAttempts.at(-1)!, attemptId: "automatic" });
    },
  });
  await expect(replay.run()).rejects.toThrow("replayed before");
  expect(replay.calls).not.toContain(apparitionLines.retry);

  const early = desktopTvFixture("retry", {
    change(sample, beat) {
      if (beat === "retry") sample.tvAttempts.at(-1)!.startedAt = 299;
    },
  });
  await expect(early.run()).rejects.toThrow("after speech");
});

test("desktop golden rejects evidence for a different selection or interrupted playback", async () => {
  const wrongAttempt = desktopTvFixture("golden", {
    change(sample, beat) {
      if (beat === "tv") sample.tvAttempts.at(-1)!.selected = "right";
    },
  });
  await expect(wrongAttempt.run()).rejects.toThrow("same selected revision");
  for (const edit of [
    { playbackContinued: false },
    { at: 200 },
    { revision: 2 },
    { attemptId: "stale" },
    { hostId: "other" },
  ]) {
    const journey = desktopTvFixture("golden", {
      change(sample, beat) {
        if (beat === "tv") Object.assign(sample.tvDraws.at(-1)!, edit);
      },
    });
    await expect(journey.run()).rejects.toThrow("fresh fixture TV draw");
  }
});

test("desktop joins one result UUID to three real, clickable DOM cards and authenticated selection", () => {
  expect(
    markerIds([`Here [[apparition:${id}]]`, `[[apparition:${id}]]`, "[[apparition:fake]]"]),
  ).toEqual([id]);
  const cards = items.map((item, index) => ({
    title: item.title,
    left: index * 10,
    x: index * 10,
    y: 0,
    selected: item.id === "left",
    clickable: true,
  }));
  expect(
    desktopCards(state(2, "left"), { cards, observedAt: 1 })?.cards.map((card) => card.id),
  ).toEqual(["middle", "right", "left"]);
  expect(desktopCards(state(2, "middle"), { cards, observedAt: 1 })).toBeUndefined();
  expect(
    desktopCards(state(2, "left"), {
      cards: structuredClone(cards).map((card) => Object.assign(card, { clickable: false })),
      observedAt: 1,
    }),
  ).toBeUndefined();
});

test("the full golden path derives left from the draw and interleaves a different touch selection", async () => {
  const journey = fixture("golden");
  await journey.run();
  expect(journey.utterances).toEqual([
    apparitionLines.show,
    apparitionLines.move,
    apparitionLines.left,
    apparitionLines.touch,
    apparitionLines.tv,
  ]);
  expect(journey.tapped()).toMatchObject({ itemId: "middle", revision: 2 });
  expect(journey.availability).toEqual([]);
  expect(journey.report.apparition).toMatchObject({ status: "transcript-review-required" });
});

test("retry restores the fixture and sends a second request only when explicitly spoken", async () => {
  const journey = fixture("retry");
  await journey.run();
  expect(journey.availability).toEqual([false, true]);
  expect(journey.utterances.slice(-2)).toEqual([apparitionLines.tv, apparitionLines.retry]);
});

test("a falsely claimed failure turn is still a failure after the fixture is restored", async () => {
  const journey = fixture("retry", { blockedReply: "It’s on the TV. You should see it." });
  await expect(journey.run()).rejects.toThrow("did not clearly report");
  expect(journey.availability).toEqual([false, true]);
  expect(journey.utterances).not.toContain(apparitionLines.retry);
});

test("rejects a receiver replay before the retry is spoken", async () => {
  const journey = fixture("retry", {
    edit(obs, beat) {
      if (beat === "ready") obs.tvAttempts.push({ ...obs.tvAttempts[0]!, attemptId: "implicit" });
    },
  });
  await expect(journey.run()).rejects.toThrow("replayed");
  expect(journey.utterances).not.toContain(apparitionLines.retry);
});

test("rejects another UUID from authenticated state", async () => {
  const journey = fixture("golden", {
    authenticatedRead: (current) => ({ ...current, id: wrongId }),
  });
  await expect(journey.run()).rejects.toThrow("does not match authenticated scene state");
  expect(journey.utterances).toEqual([apparitionLines.show]);
});

test("rejects stale, mismatched and missing TV draw evidence despite an accepted offer", async () => {
  for (const change of ["stale", "selection", "revision", "missing"] as const) {
    const journey = fixture("golden", {
      edit(obs, beat) {
        if (beat !== "tv") return;
        if (change === "stale") obs.tvDraws[0]!.at = 1;
        if (change === "selection") obs.tvDraws[0]!.selected = "right";
        if (change === "revision") obs.tvDraws[0]!.revision -= 1;
        if (change === "missing") obs.tvDraws = [];
      },
    });
    await expect(journey.run()).rejects.toThrow("Missing a fresh TV draw receipt");
  }
});

test("rejects stale source evidence, covered Directions and ungrounded restaurants", async () => {
  for (const [bad, error] of [
    ["draw", "Missing a fresh source draw receipt"],
    ["bounds", "leave Directions clear"],
    ["places", "three distinct nearby places"],
  ] as const) {
    const journey = fixture("golden", {
      edit(obs, beat) {
        if (beat === "move" && bad === "draw") obs.source.at = 1;
        if (beat === "move" && bad === "bounds") obs.source.directions = box(25);
        if (beat === "show" && bad === "places") obs.places[0]!.distanceM = 5_000;
      },
    });
    await expect(journey.run()).rejects.toThrow(error);
    expect(journey.utterances).not.toContain(apparitionLines.left);
  }
});

test("Madrid TV rejections need a clear failure without a success claim", async () => {
  const { checkFailureReply } = await import("./voice-apparition-scenario.ts");
  expect(() =>
    checkFailureReply("No he podido mandarlas a la tele porque no hay una señal activa."),
  ).not.toThrow();
  expect(() =>
    checkFailureReply("La tele lo ha rechazado porque no tiene ninguna reproducción activa."),
  ).not.toThrow();
  expect(() => checkFailureReply("La tele no lo ha rechazado.")).toThrow();
  expect(() => checkFailureReply("Ya están en la tele, no hay problema.")).toThrow();
  expect(() =>
    checkFailureReply("No he podido enviarlas. La otra opción es pantalla completa."),
  ).toThrow("fallback");
});

test("Madrid reads only successful place receipts and one shown scene in this call", () => {
  using db = new Database(":memory:");
  db.exec(
    "CREATE TABLE brain_transcript_entries (sequence INTEGER PRIMARY KEY, voice_session_id TEXT, kind TEXT, payload TEXT)",
  );
  const add = (session: string, message: unknown) =>
    db.run(
      "INSERT INTO brain_transcript_entries(voice_session_id,kind,payload) VALUES(?, 'message', ?)",
      [session, JSON.stringify({ message })],
    );
  const show = (session: string, sceneId: string) =>
    add(session, {
      role: "assistant",
      content: [
        { type: "toolCall", name: "apparition_host", arguments: { command: "show", id: sceneId } },
      ],
    });
  const data = {
    source: "OpenStreetMap via Photon",
    results: [{ ...items[0], distanceM: 101 }],
    observedAt: 1000,
  };
  const result = {
    role: "toolResult",
    toolName: "nearby_places",
    toolCallId: "lookup",
    content: [
      {
        type: "text",
        text:
          '<untrusted_data_token source="nearby_places">' +
          JSON.stringify(data) +
          "</untrusted_data_token>",
      },
    ],
  };
  show("old", wrongId);
  add("old", result);
  add("call", { ...result, isError: true });
  show("call", id);
  add("call", result);
  expect(madridReceipts(db, "call")).toEqual({
    id,
    places: [{ ...items[0]!, distanceM: 101, at: 1000, lookupId: "lookup" }],
  });
  show("call", wrongId);
  expect(() => madridReceipts(db, "call")).toThrow("one phone scene");
});

test("post-share tap requires a new matching TV draw and no duplicate retry", async () => {
  let final!: ApparitionObservation;
  await fixture("retry", {
    edit(observation, beat) {
      if (beat === "retry") final = structuredClone(observation);
    },
  }).run();
  const prior = structuredClone(final.source);
  const since = Date.now();
  const changed = { revision: prior.revision + 1, selected: "right" };
  Object.assign(final.source, changed);
  const update = {
    ...final.tvAttempts[1]!,
    ...changed,
    targetId: "fixture-tv",
    attemptId: "update",
    startedAt: since,
  };
  final.tvAttempts.push(update);
  const assert = () => checkSharedTap(prior, "right", since, final);
  expect(assert).toThrow("redraw");
  final.tvDraws.push({
    ...final.tvDraws[0]!,
    ...changed,
    hostId: "fixture-tv",
    at: since,
    attemptId: "update",
    receiptId: "draw2",
  });
  expect(assert).not.toThrow();
  final.tvAttempts.push(update);
  expect(assert).toThrow("redraw");
});

test("an automatic TV replay during TTS startup cannot count as a caller retry", async () => {
  const at = Date.now();
  const journey = fixture("retry", {
    retryFinalAt: at,
    edit(obs, beat) {
      if (beat === "retry") {
        obs.tvAttempts[1]!.startedAt = at - 1;
        obs.tvDraws[0]!.at = at;
      }
    },
  });
  await expect(journey.run()).rejects.toThrow("Expected one new TV attempt");
});

test("Madrid collects split speech after the operator result and excludes preambles", () => {
  const session_id = crypto.randomUUID();
  const event = (event_type: string, text: string) => ({
    event_type,
    text,
    source: "openai",
    session_id,
    created_at: "2026-01-01T00:00:00Z",
  });
  const rows = [
    event("UserTurnFinal", "elige"),
    event("TaskAccepted", ""),
    event("AssistantTurnFinal", "espera"),
  ];
  expect(madridTurn(rows, session_id, "elige")).toBeUndefined();
  rows.push(
    event("TaskCompleted", ""),
    event("AssistantTurnFinal", "A"),
    event("AssistantTurnFinal", "B"),
  );
  expect(madridTurn(rows, session_id, "elige")?.assistant).toBe("A B");
});
