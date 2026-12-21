import { join } from "node:path";
import { apparitionStateSchema } from "../packages/protocol/src/apparition.ts";
import { apparitionLines, check, normalize } from "./voice-apparition-scenario.ts";

const phoneApp = "dev.bex.skybifrost.scenelab.voice";
const mapsApp = "com.google.android.apps.maps";
const tvHost = "fixture-tv";
const phone = "emulator-5554";
const showLine = "I am near Puerta del Sol, Madrid. " + apparitionLines.show;
const lockLine = "Which restaurant did we end up picking?";
const lines = [
  showLine,
  apparitionLines.move,
  apparitionLines.left,
  apparitionLines.touch,
  apparitionLines.tv,
  lockLine,
];
const beats = ["show", "move", "left", "tap", "tv"] as const;
const stateRevisions = { initial: 1, left: 2, tap: 3, tv: 3 } as const;

type Rect = { x: number; y: number; width: number; height: number };
type Node = { label: string; rect: Rect; selected: boolean; clickable: boolean; bundleId: string };
type Delivery = {
  id: string;
  deliveryId: string;
  receiverId: string;
  revision: number;
  renderedRevision: number;
  status: string;
};
type Inspection = {
  at: number;
  state: {
    deliveries: Delivery[];
    target?: string;
    mode?: string;
    delivery?: string;
    frameRevision?: number;
  };
};
type LedgerEvent = {
  session_id: string;
  created_at: string;
  event_type: string;
  source: string;
  text: string | null;
};
type TvRow = {
  id: string;
  revision: number;
  selected: string;
  attemptId: string;
  targetId?: string;
  startedAt?: number;
  outcome?: string;
  hostId?: string;
  at?: number;
  receiptId?: string;
  playbackContinued?: boolean;
};

function ordered(...times: Array<number | undefined>) {
  return times.every(
    (at, index) => Number.isFinite(at) && (index === 0 || at! > times[index - 1]!),
  );
}

function sameRect(a: Rect, b: Rect) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function readSnapshot(
  file: unknown,
  beat: string,
  title: string,
  titles: string[],
  allowInitialOverlap = false,
) {
  const snapshot = file as { at: number; data: Node[] };
  check(Array.isArray(snapshot?.data), `${beat}.json needs device snapshot data`);
  const nodes = snapshot.data.filter((node) => node.bundleId === phoneApp);
  const directions = snapshot.data.filter(
    (node) => node.bundleId === mapsApp && node.label === "Directions",
  );
  const handles = nodes.filter((node) => node.label === "Move scene panel");
  check(
    directions.length === 1 && handles.length === 1 && nodes.some((node) => node.label === title),
    `${beat}: missing Maps Directions or the original scene panel`,
  );
  const direction = directions[0]!.rect;
  for (const { rect } of [...nodes, directions[0]!]) {
    check(
      rect &&
        [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) &&
        rect.x >= 0 &&
        rect.y >= 0 &&
        rect.width > 0 &&
        rect.height > 0,
      `${beat}: invalid device bounds`,
    );
  }
  const panel = {
    left: Math.min(...nodes.map(({ rect }) => rect.x)),
    top: Math.min(...nodes.map(({ rect }) => rect.y)),
    right: Math.max(...nodes.map(({ rect }) => rect.x + rect.width)),
    bottom: Math.max(...nodes.map(({ rect }) => rect.y + rect.height)),
  };
  const overlapsDirections =
    panel.right > direction.x &&
    panel.left < direction.x + direction.width &&
    panel.bottom > direction.y &&
    panel.top < direction.y + direction.height;
  check(
    !overlapsDirections || (beat === "show" && allowInitialOverlap),
    `${beat}: scene panel covers Directions`,
  );

  const tiles = nodes
    .filter((node) => node.clickable === true && titles.includes(node.label))
    .toSorted((a, b) => a.rect.x - b.rect.x);
  check(
    tiles.length === titles.length &&
      new Set(tiles.map((tile) => tile.label)).size === titles.length &&
      Math.max(...tiles.map((tile) => tile.rect.y)) <
        Math.min(...tiles.map((tile) => tile.rect.y + tile.rect.height)) &&
      tiles.every(
        (tile, index) =>
          typeof tile.selected === "boolean" &&
          (index === 0 || tiles[index - 1]!.rect.x + tiles[index - 1]!.rect.width <= tile.rect.x),
      ),
    `${beat}: expected three distinct clickable tiles in the same row`,
  );
  return { at: snapshot.at, overlapsDirections, direction, handle: handles[0]!.rect, tiles };
}

export function checkAndroidApparitionEvidence(files: Record<string, unknown>) {
  const events = (files["report.json"] as { events: LedgerEvent[] })?.events;
  check(
    Array.isArray(events) && events.length > 0,
    "report.json needs the actual voice ledger events",
  );
  const sessionId = events[0]!.session_id;
  const eventTime = (event: LedgerEvent) => Date.parse(event.created_at);
  check(
    sessionId &&
      events.every(
        (event, index) =>
          event.session_id === sessionId &&
          Number.isFinite(eventTime(event)) &&
          (index === 0 || eventTime(events[index - 1]!) <= eventTime(event)),
      ) &&
      events.filter((event) => event.event_type === "SessionReady").length === 1,
    "Expected one chronological voice session",
  );
  const callers = events.filter((event) => event.event_type === "UserTurnFinal");
  check(
    callers.length === 5 || callers.length === 6,
    "Expected the five scenario voice turns, with one optional lock follow-up",
  );
  for (const [index, caller] of callers.entries()) {
    const expected = normalize(lines[index]!);
    const heard = normalize(caller.text ?? "");
    check(
      caller.source === "openai" &&
        (heard === expected || (index === 0 && heard === expected.replace(/^i am /, "i m "))),
      `Unexpected caller transcript at turn ${index + 1}`,
    );
    const audio = files[`${index + 1}/report.json`] as {
      passed: boolean;
      device: string;
      mode: string;
      turns: Array<{ said: string; speakerSecondsSincePromptStart: number }>;
    };
    check(
      audio?.passed === true &&
        audio.device === phone &&
        audio.mode === "call" &&
        audio.turns?.length === 1 &&
        audio.turns[0]!.said === lines[index] &&
        Number.isFinite(audio.turns[0]!.speakerSecondsSincePromptStart) &&
        audio.turns[0]!.speakerSecondsSincePromptStart >= 0.15,
      `Missing audible speaker capture for turn ${index + 1}`,
    );
  }
  const [showAt, moveAt, leftAt, recallAt, tvAt, lockAt] = callers.map(eventTime);
  const spoken = (index: number, after: number, contains: string[]) =>
    events.find(
      (event) =>
        event.event_type === "AssistantTurnFinal" &&
        event.source === "openai" &&
        eventTime(event) > after &&
        eventTime(event) < (callers[index + 1] ? eventTime(callers[index + 1]!) : Infinity) &&
        contains.every((term) =>
          ` ${normalize(event.text ?? "")} `.includes(` ${normalize(term)} `),
        ),
    );

  let phoneDelivery: Delivery | undefined;
  function inspect(beat: keyof typeof stateRevisions) {
    const file = files[`${beat}.state.json`] as Inspection;
    const parsed = apparitionStateSchema.safeParse(file?.state);
    check(
      parsed.success && "scene" in parsed.data,
      `${beat}: missing full authenticated scene state`,
    );
    const state = parsed.data;
    const revision = stateRevisions[beat];
    check(
      state.revision === revision && state.scene.layout === "row" && state.scene.items.length === 3,
      `${beat}: wrong scene revision or layout`,
    );
    const deliveries = file.state.deliveries?.filter(
      (delivery) =>
        delivery.id === state.id &&
        delivery.deliveryId &&
        delivery.receiverId &&
        delivery.status === "rendered" &&
        delivery.revision === revision &&
        delivery.renderedRevision === revision,
    );
    check(
      deliveries?.length === 1,
      `${beat}: missing rendered phone delivery for revision ${revision}`,
    );
    const delivery = deliveries[0]!;
    phoneDelivery ??= delivery;
    check(
      delivery.deliveryId === phoneDelivery.deliveryId &&
        delivery.receiverId === phoneDelivery.receiverId,
      `${beat}: the original phone delivery changed`,
    );
    return { at: file.at, state, inspection: file.state };
  }
  const [initial, left, tap, tv] = [
    inspect("initial"),
    inspect("left"),
    inspect("tap"),
    inspect("tv"),
  ];

  const { id, title, scene } = initial.state;
  const titles = scene.items.map((item) => item.title);
  check(
    new Set(titles.map(normalize)).size === 3 &&
      titles.every((name) => normalize(name)) &&
      new Set(scene.items.map((item) => item.id)).size === 3,
    "Expected three distinct restaurants",
  );
  check(
    [left, tap, tv].every(
      ({ state }) =>
        state.id === id &&
        state.title === title &&
        state.scene.items.every(
          (item, index) => item.id === scene.items[index]?.id && item.title === titles[index],
        ),
    ),
    "Scene identity or tiles changed",
  );
  const snapshot = (beat: (typeof beats)[number]) =>
    readSnapshot(files[`${beat}.json`], beat, title, titles);
  const [show, move, leftView, tapView, tvView] = [
    snapshot("show"),
    snapshot("move"),
    snapshot("left"),
    snapshot("tap"),
    snapshot("tv"),
  ];
  check(
    ordered(
      showAt,
      show.at,
      moveAt,
      move.at,
      leftAt,
      leftView.at,
      tapView.at,
      recallAt,
      tvAt,
      tvView.at,
    ) &&
      ordered(showAt, initial.at, moveAt) &&
      ordered(leftAt, left.at, tapView.at) &&
      ordered(Math.max(left.at, leftView.at), tap.at, recallAt) &&
      ordered(tvAt, tv.at) &&
      (lockAt === undefined || ordered(Math.max(tv.at, tvView.at), lockAt)),
    "Phone captures, inspections and voice turns are out of sequence",
  );
  check(
    [move, leftView, tapView, tvView].every((view) => sameRect(view.direction, show.direction)),
    "The Maps Directions bounds changed across captures",
  );
  check(
    (show.handle.x !== move.handle.x || show.handle.y !== move.handle.y) &&
      move.tiles.every((tile) => {
        const previous = show.tiles.find((shown) => shown.label === tile.label)!.rect;
        return tile.rect.x !== previous.x || tile.rect.y !== previous.y;
      }),
    "The panel and all three tiles must move after the voice request",
  );

  const leftTile = move.tiles[0]!.label;
  const tapTile = tapView.tiles.find((tile) => tile.selected)?.label;
  check(tapTile && tapTile !== leftTile, "The pointer tap must select a different tile");
  const idFor = (label: string) => scene.items.find((item) => item.title === label)!.id;
  check(
    initial.state.scene.selected === undefined &&
      left.state.scene.selected === idFor(leftTile) &&
      tap.state.scene.selected === idFor(tapTile) &&
      tv.state.scene.selected === idFor(tapTile) &&
      [show, move, leftView, tapView, tvView].every(
        (view, index) =>
          view.tiles
            .filter((tile) => tile.selected)
            .map((tile) => tile.label)
            .join() === ["", "", leftTile, tapTile, tapTile][index],
      ),
    "The rendered selection does not match the leftmost tile, pointer tap and authenticated revisions",
  );
  check(
    spoken(0, showAt!, titles) &&
      spoken(1, moveAt!, ["moved", "panel"]) &&
      spoken(2, leftAt!, [leftTile]) &&
      spoken(3, recallAt!, [tapTile]),
    "Missing spoken scene, move, left selection or tapped restaurant reply",
  );

  const rows = files["draw.json"] as TvRow[];
  const [attempt, draw] = Array.isArray(rows) ? rows : [];
  check(
    rows?.length === 2 &&
      attempt &&
      draw &&
      [attempt, draw].every(
        (row) => row.id === id && row.revision === 3 && row.selected === idFor(tapTile),
      ) &&
      attempt.outcome === "accepted" &&
      attempt.targetId === tvHost &&
      draw.hostId === tvHost &&
      attempt.attemptId &&
      draw.attemptId === attempt.attemptId &&
      draw.receiptId &&
      draw.playbackContinued === true &&
      ordered(tvAt, attempt.startedAt, draw.at, Math.min(tv.at, tvView.at)),
    "TV needs one fresh matching accepted attempt and draw receipt with continued playback",
  );
  check(
    tv.state.presented &&
      tv.inspection.target === tvHost &&
      tv.inspection.mode === "overlay" &&
      tv.inspection.delivery === "accepted" &&
      tv.inspection.frameRevision === 3 &&
      spoken(4, draw.at!, [tapTile, "living room tv"]),
    "TV scene inspection or post-draw spoken reply is missing",
  );
  return {
    sessionId,
    sceneId: id,
    revisions: [1, 2, 3, 3],
    left: leftTile,
    tapped: tapTile,
    tvReceiptId: draw.receiptId,
    playbackContinued: true,
    status: "transcript-review-required",
  };
}

if (import.meta.main) {
  const [folder, ...extra] = process.argv.slice(2);
  check(folder && extra.length === 0, "Use scripts/android-apparition-evidence.ts <run-directory>");
  const files: Record<string, unknown> = {};
  async function load(name: string) {
    files[name] = await Bun.file(join(folder!, name))
      .json()
      .catch(() => {
        throw new Error(`Missing or invalid JSON: ${name}`);
      });
  }
  await Promise.all([
    load("report.json"),
    load("draw.json"),
    ...beats.map((beat) => load(`${beat}.json`)),
    ...Object.keys(stateRevisions).map((beat) => load(`${beat}.state.json`)),
    ...lines.map(async (_, index) => {
      const name = `${index + 1}/report.json`;
      if (index === 5 && !(await Bun.file(join(folder, name)).exists())) return;
      await load(name);
      const wav = Bun.file(join(folder, `${index + 1}/recording.wav`));
      check(
        (await wav.exists()) && wav.size > 44,
        `Missing speaker recording for turn ${index + 1}`,
      );
    }),
  ]);
  console.log(JSON.stringify(checkAndroidApparitionEvidence(files), null, 2));
}
