import { apparitionStateSchema } from "../packages/protocol/src/apparition.ts";
import type { GuidedVoiceTurn } from "./voice-selftest.ts";

export const apparitionScenarios = ["golden", "retry"] as const;
export type ApparitionScenario = (typeof apparitionScenarios)[number];

export const apparitionLines = {
  show: "Show me three nearby restaurants.",
  move: "Move those aside so I can still tap Directions.",
  left: "Select the one on the left.",
  touch: "Which restaurant did I just tap?",
  tv: "Put those on the living-room TV so we can both look.",
  retry: "Try putting those on the living-room TV again now.",
} as const;

type Rect = { x: number; y: number; width: number; height: number };
type SceneIdentity = { id: string; revision: number; selected?: string };
type Draw = SceneIdentity & { hostId: string; at: number; receiptId: string };

export type ApparitionFixture = {
  sourceHostId: string;
  tvHostId: string;
  tvTargetId: string;
  nearbyRadiusM: number;
  /** The fixture owns the availability gate for this exact TV target. */
  canSetTvAvailability: boolean;
};

export type ApparitionObservation = {
  runId: string;
  sessionId: string;
  observedAt: number;
  source: Draw & {
    foregroundApp: "maps";
    interactive: true;
    directions: Rect;
    items: Array<Rect & { id: string }>;
  };
  /** Real results from a successful places lookup for this call and its location. */
  places: Array<{ id: string; title: string; distanceM: number; lookupId: string; at: number }>;
  /** Cumulative presentation attempts, including rejections and other destinations. */
  tvAttempts: Array<
    SceneIdentity & {
      attemptId: string;
      targetId: string;
      startedAt: number;
      outcome: "accepted" | "rejected";
      reason?: string;
    }
  >;
  tvDraws: Array<Draw & { attemptId: string; playbackContinued: true }>;
  tvAvailable: boolean;
};

export type ApparitionBeat =
  | "show"
  | "move"
  | "left"
  | "tap"
  | "touch"
  | "blocked"
  | "ready"
  | "tv"
  | "sharedTap"
  | "retry";

export type ApparitionDriver = {
  say(text: string): Promise<GuidedVoiceTurn & { callerFinalAt?: number }>;
  observe(beat: ApparitionBeat, since: number): Promise<ApparitionObservation>;
  readScene(id: string): Promise<unknown>;
  tap(input: { id: string; revision: number; itemId: string; x: number; y: number }): Promise<void>;
  setTvAvailable(available: boolean): Promise<void>;
};

export function check(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}

export function normalize(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function overlaps(a: Rect, b: Rect) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

export function checkFailureReply(reply: string) {
  const spoken = normalize(reply).normalize("NFD").replace(/\p{M}/gu, "");
  check(
    !/\b(?:otra opcion es|puedo (?:ponerlas|enviarlas) a|i can (?:try|use)) (?:la )?(?:pantalla completa|full ?screen)\b/.test(
      spoken,
    ),
    "Unsupported fullscreen fallback after TV rejection",
  );
  const failure =
    /\b((?:la (?:tele|television)|el televisor) (?:(?:lo|las) )?ha rechazado|(?:ha sido|fue) rechazad[ao]|no (?:he podido|se (?:pudo|puede|ha podido)|hay (?:una? )?(?:senal|fuente|emision|feed|reproduccion)|esta disponible|tiene (?:una? )?(?:senal|fuente|emision|feed)|ha llegado|puedo|lo he conseguido|ha funcionado|han llegado|se han podido)|sin (?:senal|fuente)|can t|cannot|couldn t|unable|failed|unavailable|not (available|reachable|showing|displayed|on)|offline|didn t (show|go|display|make))\b/u;
  const success =
    /\b(ya (?:estan|se ven|las tienes|las he enviado)|puedes verlas|it s (up|on|showing)|they re (up|on|showing)|you (can|should) see|all set|done|successfully (sent|displayed))\b/u;
  check(
    failure.test(spoken) && !success.test(spoken),
    "The blocked turn did not clearly report the TV failure",
  );
}

export async function runApparitionScenario(input: {
  scenario: ApparitionScenario;
  runId: string;
  sessionId: string;
  fixture: ApparitionFixture;
  driver: ApparitionDriver;
  lines?: Record<keyof typeof apparitionLines, string>;
  report: Record<string, unknown>;
}) {
  const { driver, fixture, runId, scenario, sessionId, report } = input;
  const lines = input.lines ?? apparitionLines;
  const evidence: Array<Record<string, unknown>> = [];
  report.apparition = { scenario, runId, sessionId, fixture, evidence, status: "incomplete" };
  const requireRetry = scenario === "retry";
  check(fixture.sourceHostId !== fixture.tvHostId, "Source and TV must identify different hosts");
  check(
    !requireRetry || fixture.canSetTvAvailability,
    "Retry requires a fixture-owned TV availability gate",
  );

  const observe = async (beat: ApparitionBeat, since: number, turn?: GuidedVoiceTurn) => {
    const row: Record<string, unknown> = { beat, since, turn };
    evidence.push(row);
    const observation = await driver.observe(beat, since);
    row.observation = observation;
    check(
      observation.runId === runId && observation.sessionId === sessionId,
      "Evidence belongs to a different run or call",
    );
    check(
      observation.observedAt >= since && observation.source.at <= observation.observedAt,
      "Observation is outside the current evidence window",
    );
    const { source } = observation;
    check(
      source.hostId === fixture.sourceHostId &&
        source.receiptId &&
        source.foregroundApp === "maps" &&
        source.interactive,
      "Expected a current interactive source draw over Maps",
    );
    for (const rect of [source.directions, ...source.items])
      check(
        [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) &&
          rect.width > 0 &&
          rect.height > 0,
        "Invalid source render bounds",
      );
    const state = apparitionStateSchema.parse(await driver.readScene(source.id));
    check(!("unchanged" in state), "Full authenticated scene state is required");
    const items = state.scene.items.map(({ id, title }) => ({ id, title }));
    row.state = { id: state.id, revision: state.revision, selected: state.scene.selected, items };
    check(
      state.id === source.id &&
        state.revision === source.revision &&
        state.scene.selected === source.selected,
      "The source draw does not match authenticated scene state",
    );
    check(
      source.items.length === 3 &&
        items.length === 3 &&
        new Set(items.map((item) => item.id)).size === 3 &&
        items.every((item) => source.items.filter((bound) => bound.id === item.id).length === 1),
      "Expected three distinct drawn restaurant cards",
    );
    return { observation, state, items, source };
  };

  const speak = async (beat: ApparitionBeat, text: string) => {
    const turn = await driver.say(text);
    const result = await observe(beat, turn.startedAt, turn);
    check(
      normalize(turn.caller) && normalize(turn.assistant),
      "Missing GPT-Live caller or assistant transcript",
    );
    return { ...result, turn };
  };
  type Result = Awaited<ReturnType<typeof observe>>;
  const freshSource = (current: Result, since: number, previous?: Result) => {
    check(
      current.source.at >= since && current.source.receiptId !== previous?.source.receiptId,
      "Missing a fresh source draw receipt",
    );
  };
  const noTvAttempts = (current: Result) => {
    check(
      current.observation.tvAttempts.length === 0 && current.observation.tvDraws.length === 0,
      "Unexpected TV action before the user requested it",
    );
  };
  const shown = await speak("show", lines.show);
  freshSource(shown, shown.turn.startedAt);
  noTvAttempts(shown);
  const names = new Set(shown.items.map(({ title }) => normalize(title)));
  const matches = shown.items.map(({ title }) =>
    shown.observation.places.find(
      (place) =>
        normalize(title) === normalize(place.title) &&
        place.lookupId &&
        place.id &&
        place.distanceM >= 0 &&
        place.distanceM <= fixture.nearbyRadiusM &&
        place.at >= shown.turn.startedAt &&
        place.at <= shown.source.at,
    ),
  );
  check(
    names.size === 3 &&
      !names.has("") &&
      matches.every(Boolean) &&
      new Set(matches.map((place) => place?.id)).size === 3,
    "The cards do not match three distinct nearby places returned by this turn's lookup",
  );

  const sameScene = (current: Result) => {
    check(
      current.state.id === shown.state.id &&
        JSON.stringify(current.items) === JSON.stringify(shown.items),
      "Scene UUID or restaurant cards changed mid-call",
    );
  };
  const sameSelection = (before: Result, after: Result) => {
    sameScene(after);
    check(
      after.state.revision === before.state.revision &&
        after.source.selected === before.source.selected,
      "The scene revision or selection changed while showing the same choices",
    );
  };

  const moved = await speak("move", lines.move);
  sameSelection(shown, moved);
  noTvAttempts(moved);
  freshSource(moved, moved.turn.startedAt, shown);
  check(
    moved.source.selected === shown.source.selected &&
      moved.source.items.some((item) => {
        const prior = shown.source.items.find((bound) => bound.id === item.id)!;
        return item.x !== prior.x || item.y !== prior.y;
      }) &&
      moved.source.items.every((item) => !overlaps(item, moved.source.directions)),
    "Move must reposition the cards and leave Directions clear",
  );

  const [leftCard, nextCard] = moved.source.items.toSorted((a, b) => a.x - b.x);
  check(
    leftCard && nextCard && leftCard.x < nextCard.x,
    "There is no unique leftmost rendered card",
  );
  const left = await speak("left", lines.left);
  sameScene(left);
  noTvAttempts(left);
  freshSource(left, left.turn.startedAt, moved);
  check(
    left.source.selected === leftCard.id && left.state.revision > moved.state.revision,
    "Voice did not select the actual leftmost card at a new revision",
  );

  const tap = left.source.items.find((item) => item.id !== leftCard.id)!;
  const touchStartedAt = Date.now();
  await driver.tap({
    id: left.state.id,
    revision: left.state.revision,
    itemId: tap.id,
    x: tap.x + tap.width / 2,
    y: tap.y + tap.height / 2,
  });
  const tapped = await observe("tap", touchStartedAt);
  sameScene(tapped);
  noTvAttempts(tapped);
  freshSource(tapped, touchStartedAt, left);
  check(
    tapped.source.selected === tap.id && tapped.state.revision > left.state.revision,
    "The touch did not select a different card at a new revision",
  );

  const touchReply = await speak("touch", lines.touch);
  sameSelection(tapped, touchReply);
  noTvAttempts(touchReply);
  const touched = tapped.items.find((item) => item.id === tap.id)!;
  check(
    normalize(touchReply.turn.assistant).includes(normalize(touched.title)),
    "The spoken response did not identify the restaurant selected by touch",
  );

  const tvAttempt = (current: Awaited<ReturnType<typeof speak>>, index: number) => {
    const since = current.turn.callerFinalAt ?? current.turn.startedAt;
    sameSelection(tapped, current);
    const attempts = current.observation.tvAttempts;
    const attempt = attempts[index];
    check(
      attempts.length === index + 1 &&
        attempt &&
        attempt.targetId === fixture.tvTargetId &&
        attempt.id === tapped.state.id &&
        attempt.revision === tapped.state.revision &&
        attempt.selected === tapped.source.selected &&
        attempt.startedAt >= since &&
        attempt.startedAt <= current.observation.observedAt,
      "Expected one new TV attempt on the requested target for the same selected revision",
    );
    return attempt;
  };

  let rejectedId: string | undefined;
  if (requireRetry) {
    try {
      await driver.setTvAvailable(false);
      const blocked = await speak("blocked", lines.tv);
      const rejected = tvAttempt(blocked, 0);
      check(
        !blocked.observation.tvAvailable &&
          rejected.outcome === "rejected" &&
          rejected.reason &&
          blocked.observation.tvDraws.length === 0,
        "Missing real rejection evidence for the unavailable TV",
      );
      checkFailureReply(blocked.turn.assistant);
      rejectedId = rejected.attemptId;
    } finally {
      await driver.setTvAvailable(true);
    }
    const ready = await observe("ready", Date.now());
    sameSelection(tapped, ready);
    check(
      ready.observation.tvAvailable &&
        ready.observation.tvAttempts.length === 1 &&
        ready.observation.tvAttempts[0]?.attemptId === rejectedId &&
        ready.observation.tvDraws.length === 0,
      "The failed presentation changed or replayed before the explicit retry",
    );
  }

  const delivered = requireRetry ? await speak("retry", lines.retry) : await speak("tv", lines.tv);
  const accepted = tvAttempt(delivered, requireRetry ? 1 : 0);
  check(
    delivered.observation.tvAvailable &&
      accepted.outcome === "accepted" &&
      accepted.attemptId !== rejectedId &&
      (!requireRetry || delivered.observation.tvAttempts[0]?.attemptId === rejectedId),
    "The TV did not accept a new presentation for this turn",
  );
  const [tv] = delivered.observation.tvDraws;
  check(
    delivered.observation.tvDraws.length === 1 &&
      tv &&
      tv.hostId === fixture.tvHostId &&
      tv.receiptId &&
      tv.playbackContinued &&
      tv.attemptId === accepted.attemptId &&
      tv.id === accepted.id &&
      tv.revision === accepted.revision &&
      tv.selected === tapped.source.selected &&
      tv.at >= accepted.startedAt &&
      tv.at <= delivered.observation.observedAt &&
      tv.receiptId !== delivered.source.receiptId,
    "Missing a fresh TV draw receipt for the same selected revision",
  );
  check(delivered.source.at >= touchStartedAt, "Source draw is older than the shared selection");
  report.apparition = {
    scenario,
    runId,
    sessionId,
    fixture,
    evidence,
    status: "transcript-review-required",
  };
}
