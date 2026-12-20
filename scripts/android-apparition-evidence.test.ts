import { expect, test } from "bun:test";
import { checkAndroidApparitionEvidence } from "./android-apparition-evidence.ts";
import { apparitionLines } from "./voice-apparition-scenario.ts";

function node(label: string, x: number, y: number, clickable = false, selected = false) {
  return {
    bundleId: "dev.bex.skybifrost.scenelab.voice",
    label,
    rect: { x, y, width: 10, height: 10 },
    clickable,
    selected,
  };
}

function event(ms: number, event_type: string, message: string | null, source = "openai") {
  return {
    session_id: "one-call",
    created_at: new Date(ms).toISOString(),
    event_type,
    source,
    text: message,
  };
}

function evidence() {
  const id = "12345678-1234-4234-8234-123456789abc";
  const title = "Restaurants near Puerta del Sol";
  const items = [
    { id: "first", title: "Cafe First" },
    { id: "second", title: "Cafe Second" },
    { id: "third", title: "Cafe Third" },
  ];
  const snapshot = (at: number, x: number, selected?: string) => {
    return {
      at,
      data: [
        node("Move scene panel", x, 0),
        node(title, x + 12, 0),
        ...items.map((item, index) =>
          node(item.title, x + 12 * index, 12, true, item.id === selected),
        ),
        { ...node("Directions", 100, 10), bundleId: "com.google.android.apps.maps" },
      ],
    };
  };
  const inspection = (at: number, revision: number, selected?: string) => ({
    at,
    state: {
      id,
      title,
      body: "",
      revision,
      presented: false,
      scene: { layout: "row", position: "center", motion: "deal", items, selected },
      deliveries: [
        {
          id,
          deliveryId: "original-delivery",
          receiverId: "phone-receiver",
          status: "rendered",
          revision,
          renderedRevision: revision,
        },
      ],
    },
  });
  const tvState = inspection(62, 3, "second");
  Object.assign(tvState.state, {
    presented: true,
    mode: "overlay",
    target: "fixture-tv",
    delivery: "accepted",
    frameRevision: 3,
  });
  const lines = [
    "I am near Puerta del Sol, Madrid. " + apparitionLines.show,
    apparitionLines.move,
    apparitionLines.left,
    apparitionLines.touch,
    apparitionLines.tv,
  ];
  const events = [
    event(1, "SessionReady", null, "system"),
    ...[
      "Cafe First, Cafe Second and Cafe Third",
      "I moved the panel",
      "Cafe First",
      "You tapped Cafe Second",
      "I sent Cafe Second to the living-room TV",
    ].flatMap((reply, index) => [
      event(10 * (index + 1), "UserTurnFinal", lines[index]!),
      event(index === 4 ? 60 : 10 * (index + 1) + 1, "AssistantTurnFinal", reply),
    ]),
  ];
  const tvScene = { id, revision: 3, selected: "second", attemptId: "tv-attempt" };
  const attempt = { ...tvScene, targetId: "fixture-tv", startedAt: 55, outcome: "accepted" };
  const draw = {
    ...tvScene,
    hostId: "fixture-tv",
    at: 56,
    receiptId: "tv-draw",
    playbackContinued: true,
  };
  const tvEvidence: [typeof attempt, typeof draw] = [attempt, draw];
  const speaker = lines.map((said) => ({
    device: "emulator-5554",
    mode: "call",
    passed: true,
    turns: [{ said, speakerSecondsSincePromptStart: 1 }],
  }));
  return {
    "report.json": { events },
    "show.json": snapshot(12, 0),
    "move.json": snapshot(22, 30),
    "left.json": snapshot(33, 30, "first"),
    "tap.json": snapshot(35, 30, "second"),
    "tv.json": snapshot(61, 30, "second"),
    "initial.state.json": inspection(13, 1),
    "left.state.json": inspection(32, 2, "first"),
    "tap.state.json": inspection(34, 3, "second"),
    "tv.state.json": tvState,
    "draw.json": tvEvidence,
    "1/report.json": speaker[0]!,
    "2/report.json": speaker[1]!,
    "3/report.json": speaker[2]!,
    "4/report.json": speaker[3]!,
    "5/report.json": speaker[4]!,
  };
}

test("matches the spoken, phone and TV sequence on one scene", () => {
  expect(checkAndroidApparitionEvidence(evidence())).toMatchObject({
    revisions: [1, 2, 3, 3],
    left: "Cafe First",
    tapped: "Cafe Second",
    tvReceiptId: "tv-draw",
    playbackContinued: true,
    status: "transcript-review-required",
  });
});

const failures: Array<[string, (files: ReturnType<typeof evidence>) => void]> = [
  [
    "voice session",
    (files) => {
      files["report.json"].events[3]!.session_id = "another-call";
    },
  ],
  [
    "caller transcript",
    (files) => {
      files["report.json"].events[5]!.text = "Select the middle one";
    },
  ],
  [
    "audible speaker capture",
    (files) => {
      files["4/report.json"].turns[0]!.speakerSecondsSincePromptStart = 0;
    },
  ],
  [
    "spoken scene, move, left selection or tapped restaurant reply",
    (files) => {
      files["report.json"].events[8]!.text = "You tapped Cafe First";
    },
  ],
  [
    "covers Directions",
    (files) => {
      files["move.json"].data.at(-1)!.rect.x = 33;
    },
  ],
  [
    "must move",
    (files) => {
      files["move.json"].data = files["show.json"].data;
    },
  ],
  [
    "wrong scene revision",
    (files) => {
      files["tap.state.json"].state.revision = 2;
    },
  ],
  [
    "missing rendered phone delivery",
    (files) => {
      files["left.state.json"].state.deliveries[0]!.renderedRevision = 1;
    },
  ],
  [
    "out of sequence",
    (files) => {
      files["tap.state.json"].at = 29;
    },
  ],
  [
    "must select a different tile",
    (files) => {
      files["tap.json"].data = files["left.json"].data;
    },
  ],
  [
    "rendered selection does not match",
    (files) => {
      files["left.state.json"].state.scene.selected = "second";
    },
  ],
  [
    "fresh matching accepted attempt and draw receipt",
    (files) => {
      files["draw.json"][1]!.at = 54;
    },
  ],
  [
    "fresh matching accepted attempt and draw receipt",
    (files) => {
      files["draw.json"][1]!.attemptId = "other-attempt";
    },
  ],
  [
    "continued playback",
    (files) => {
      files["draw.json"][1]!.playbackContinued = false;
    },
  ],
];
test.each(failures)("rejects invalid evidence for %s", (message, mutate) => {
  const files = evidence();
  mutate(files);
  expect(() => checkAndroidApparitionEvidence(files)).toThrow(message);
});
