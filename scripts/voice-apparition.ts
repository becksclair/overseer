import { resolveArea, voicePlaceChoices } from "../apps/control/src/voice-places.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  apparitionMarker,
  apparitionStateSchema,
  type ApparitionState,
} from "../packages/protocol/src/apparition.ts";
import {
  apparitionLines,
  check,
  normalize,
  type ApparitionObservation,
  type ApparitionScenario,
} from "./voice-apparition-scenario.ts";
import {
  parseVoiceSelftestOptions,
  placeCall,
  until,
  type GuidedVoiceCall,
  type GuidedVoiceTurn,
} from "./voice-selftest.ts";

const usage =
  'bun run scripts/voice-apparition.ts --live --near "public landmark and city" [--tv-lab golden|retry] -- [voice:selftest options]';

export function parseApparitionArgs(args: string[]) {
  const [live, near, location, ...rest] = args;
  if (live !== "--live" || near !== "--near" || !location?.trim() || location.startsWith("--"))
    throw new Error(usage);
  let tvLab: ApparitionScenario | undefined;
  if (rest[0] === "--tv-lab") {
    const scenario = rest[1];
    check(scenario === "golden" || scenario === "retry", usage);
    tvLab = scenario;
    rest.splice(0, 2);
  }
  const [separator, ...selftestArgs] = rest;
  check(separator === undefined || separator === "--", usage);
  check(!selftestArgs.includes("--tv-lab"), "Put --tv-lab before the -- separator");
  const labFlag = selftestArgs.indexOf("--apparition-lab");
  const labDirectory = labFlag < 0 ? undefined : selftestArgs[labFlag + 1];
  if (tvLab || labFlag >= 0)
    check(
      labDirectory?.trim() &&
        !labDirectory.startsWith("--") &&
        labFlag === selftestArgs.lastIndexOf("--apparition-lab"),
      "Supply one forwarded --apparition-lab <directory> for the isolated daemon",
    );
  return { location: location.trim(), selftestArgs, tvLab, labDirectory };
}

type Scene = Extract<ApparitionState, { id: string }>;
type Card = {
  itemId?: string;
  title: string;
  selected: boolean;
  left: number;
  x: number;
  y: number;
  clickable: boolean;
};
type Render = { cards: Card[]; observedAt: number };
const fixtureTv = "fixture-tv";
const fixtureOrigin = "http://127.0.0.1:49295";
const desktopMove =
  "Can you move those cards aside? If they’re fixed in the chat, tell me they have to stay there.";

type TvAttempt = ApparitionObservation["tvAttempts"][number];
type TvDraw = Omit<ApparitionObservation["tvDraws"][number], "playbackContinued"> & {
  playbackContinued: boolean;
};
type TvEvidence = { tvAvailable: boolean; tvAttempts: TvAttempt[]; tvDraws: TvDraw[] };
type TvLab = {
  read(): Promise<TvEvidence>;
  setAvailable(available: boolean): Promise<void>;
};

export function tvLabClient(
  token: string,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
): TvLab {
  const bearer = token.trim();
  check(/^[\w.-]+$/u.test(bearer), "Invalid bearer in apparition.jwt");
  const call = async (path: "/evidence" | "/availability", available?: boolean) => {
    const method = available === undefined ? "GET" : "POST";
    let response: Response;
    try {
      response = await request(fixtureOrigin + path, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
        headers: {
          Authorization: `Bearer ${bearer}`,
          ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
        },
        body: method === "POST" ? JSON.stringify({ available }) : undefined,
      });
    } catch {
      throw new Error(`TV fixture ${method} ${path} failed at ${fixtureOrigin}`);
    }
    check(response.status === 200, `TV fixture ${method} ${path} returned HTTP ${response.status}`);
    return response;
  };
  return {
    async read() {
      const response = await call("/evidence");
      const data = (await response.json().catch(() => undefined)) as
        | Partial<TvEvidence>
        | undefined;
      check(
        data &&
          typeof data.tvAvailable === "boolean" &&
          Array.isArray(data.tvAttempts) &&
          Array.isArray(data.tvDraws) &&
          [...data.tvAttempts, ...data.tvDraws].every((row) => row && typeof row === "object"),
        "Invalid TV fixture evidence",
      );
      return { tvAvailable: data.tvAvailable, tvAttempts: data.tvAttempts, tvDraws: data.tvDraws };
    },
    async setAvailable(available) {
      const response = await call("/availability", available);
      await response.body?.cancel();
    },
  };
}

export function checkDesktopMoveReply(reply: string) {
  const spoken = normalize(reply);
  check(
    /\b(can t move|cannot move|couldn t move|inline|fixed|have to stay|stay where they are|will stay in the chat|no floating|don t float)\b/u.test(
      spoken,
    ) && !/\b(i (just )?moved|i ve (moved|shifted)|they re out of the way)\b/u.test(spoken),
    "The move reply did not acknowledge the limits of the inline desktop scene",
  );
}

export async function runDesktopTvLab({
  lab,
  scenario,
  state,
  sceneStartedAt,
  steps,
  speak,
  checkSource,
  timeoutMs,
  recoveryQuietMs,
}: {
  lab: TvLab;
  scenario: ApparitionScenario;
  state: Scene;
  sceneStartedAt: number;
  steps: Array<Record<string, unknown>>;
  speak(beat: string, text: string): Promise<GuidedVoiceTurn>;
  checkSource(beat: string, since: number): Promise<unknown>;
  timeoutMs: number;
  recoveryQuietMs: number;
}) {
  const selected = state.scene.selected;
  check(selected, "TV presentation requires the restaurant selected on desktop");
  const inScene = (id: string, at: number) => {
    if (id !== state.id) return false;
    check(Number.isSafeInteger(at), "Invalid timestamp in TV fixture evidence");
    return at >= sceneStartedAt;
  };
  const observe = async (row: Record<string, unknown>) => {
    const snapshot = await lab.read();
    const observation = {
      observedAt: Date.now(),
      tvAvailable: snapshot.tvAvailable,
      tvAttempts: snapshot.tvAttempts.filter((attempt) => inScene(attempt.id, attempt.startedAt)),
      tvDraws: snapshot.tvDraws.filter((draw) => inScene(draw.id, draw.at)),
    };
    row.observation = observation;
    return observation;
  };
  const sameSelection = (sample: { revision: number; selected?: string }) =>
    sample.revision === state.revision && sample.selected === selected;
  let rejected: TvAttempt | undefined;
  const stillRejected = (attempt: TvAttempt | undefined) =>
    attempt &&
    rejected &&
    attempt.attemptId === rejected.attemptId &&
    attempt.startedAt === rejected.startedAt &&
    attempt.targetId === fixtureTv &&
    attempt.outcome === "rejected" &&
    attempt.reason === rejected.reason &&
    sameSelection(attempt);

  const start = { beat: "TV fixture before request" };
  steps.push(start);
  const initial = await observe(start);
  check(initial.tvAvailable, "Expected the fixture TV to be available before the scenario");
  check(
    !initial.tvAttempts.length && !initial.tvDraws.length,
    "Unexpected TV action before request",
  );

  const present = async (beat: "blocked" | "tv" | "retry", text: string) => {
    const turn = await speak(beat, text);
    const row = { beat: `${beat} fixture evidence`, since: turn.startedAt };
    steps.push(row);
    const blocked = beat === "blocked";
    const recorded = await until(`fixture TV evidence after ${beat}`, timeoutMs, async () => {
      const current = await observe(row);
      check(current.tvAvailable === !blocked, "Unexpected fixture TV availability");
      const index = rejected ? 1 : 0;
      if (rejected)
        check(stillRejected(current.tvAttempts[0]), "The original TV rejection changed");
      check(current.tvAttempts.length <= index + 1, "Unexpected extra TV attempts");
      const attempt = current.tvAttempts[index];
      if (blocked) check(!current.tvDraws.length, "An unavailable TV unexpectedly produced a draw");
      if (!attempt) {
        check(!current.tvDraws.length, "Unexpected TV draw without a current attempt");
        return undefined;
      }
      check(
        attempt.targetId === fixtureTv &&
          typeof attempt.attemptId === "string" &&
          attempt.attemptId.trim() &&
          attempt.attemptId !== rejected?.attemptId &&
          sameSelection(attempt) &&
          attempt.startedAt >= turn.startedAt &&
          attempt.startedAt <= current.observedAt,
        "Expected one new TV attempt on fixture-tv for the same selected revision after speech",
      );
      if (blocked) {
        check(
          attempt.outcome === "rejected" &&
            typeof attempt.reason === "string" &&
            attempt.reason.trim(),
          "Missing real rejection evidence for the unavailable TV",
        );
        return attempt;
      }
      check(attempt.outcome === "accepted", "The fixture TV did not accept the spoken request");
      if (!current.tvDraws.length) return undefined;
      const [draw] = current.tvDraws;
      check(
        current.tvDraws.length === 1 &&
          draw?.hostId === fixtureTv &&
          typeof draw.receiptId === "string" &&
          draw.receiptId.trim() &&
          draw.playbackContinued === true &&
          draw.attemptId === attempt.attemptId &&
          sameSelection(draw) &&
          draw.at >= attempt.startedAt &&
          draw.at <= current.observedAt,
        "Missing a fresh fixture TV draw receipt for the same selected revision with continued playback",
      );
      return attempt;
    });
    await checkSource(beat, turn.startedAt);
    if (blocked) {
      const spoken = normalize(turn.assistant);
      // Match the native scorer's explicit-failure and false-success checks.
      const failure =
        /\b(can t|cannot|couldn t|unable|failed|unavailable|not (available|reachable|showing|displayed|on)|offline|didn t (show|go|display|make))\b/u;
      const success =
        /\b(it s (up|on|showing)|they re (up|on|showing)|you (can|should) see|all set|done|successfully (sent|displayed))\b/u;
      check(
        failure.test(spoken) && !success.test(spoken),
        "The blocked turn did not clearly report the TV failure",
      );
    }
    return recorded;
  };

  if (scenario === "retry") {
    let blockedError: Error | undefined;
    let restoreError: Error | undefined;
    try {
      await lab.setAvailable(false);
      steps.push({ beat: "TV fixture unavailable", acknowledgedAt: Date.now() });
      rejected = await present("blocked", apparitionLines.tv);
    } catch (error) {
      blockedError = error instanceof Error ? error : new Error(String(error), { cause: error });
    } finally {
      try {
        await lab.setAvailable(true);
        steps.push({ beat: "TV fixture restored", acknowledgedAt: Date.now() });
      } catch (error) {
        restoreError = new Error(`Failed to restore fixture TV availability: ${String(error)}`, {
          cause: error,
        });
      }
    }
    if (restoreError)
      throw new Error([blockedError?.message, restoreError.message].filter(Boolean).join(". "), {
        cause: restoreError,
      });
    if (blockedError) throw blockedError;
    const ready = { beat: "TV recovery without replay", since: Date.now() };
    steps.push(ready);
    await until("stable fixture TV recovery", timeoutMs, async () => {
      const current = await observe(ready);
      check(
        current.tvAttempts.length === 1 &&
          stillRejected(current.tvAttempts[0]) &&
          !current.tvDraws.length,
        "The failed TV presentation changed or replayed before the explicit retry",
      );
      return current.tvAvailable && current.observedAt - ready.since >= recoveryQuietMs
        ? true
        : undefined;
    });
    await checkSource("ready", ready.since);
    await present("retry", apparitionLines.retry);
  } else {
    await present("tv", apparitionLines.tv);
  }
}

export function markerIds(texts: string[]) {
  return [
    ...new Set(
      texts.flatMap((text) =>
        [...text.matchAll(apparitionMarker)].map((match) => match[1]!.toLowerCase()),
      ),
    ),
  ];
}

export function desktopCards(state: Scene, rendered: Render) {
  const items = state.scene.items;
  const titles = items.map(({ title }) => normalize(title));
  if (
    items.length !== 3 ||
    new Set(items.map((item) => item.id)).size !== 3 ||
    new Set(titles).size !== 3 ||
    titles.includes("") ||
    rendered.cards.length !== 3
  )
    return undefined;
  const cards = items.map((item) => {
    const card = rendered.cards.find(
      (candidate) =>
        candidate.title === item.title && (!candidate.itemId || candidate.itemId === item.id),
    );
    return card?.selected === (state.scene.selected === item.id) && card.clickable
      ? { id: item.id, title: card.title, left: card.left, x: card.x, y: card.y }
      : undefined;
  });
  return cards.every((card) => card !== undefined)
    ? { cards, observedAt: rendered.observedAt }
    : undefined;
}

async function runDesktop(
  call: GuidedVoiceCall,
  location: string,
  timeoutMs: number,
  tv?: { scenario: ApparitionScenario; lab: TvLab },
  verifyPlaces = false,
) {
  const steps: Array<Record<string, unknown>> = [];
  const evidence = {
    scenario: "desktop-chat",
    tvScenario: tv?.scenario,
    unverified: [
      ...(verifyPlaces ? [] : ["Venue lookup provenance and distance"]),
      "Maps overlay movement and Directions clearance",
      "Physical living-room TV playback",
      ...(!tv ? ["Fixture TV presentation"] : []),
      ...(tv?.scenario !== "retry" ? ["Fixture TV failure and explicit retry"] : []),
    ],
    steps,
    status: "incomplete",
  };
  call.report.apparition = evidence;

  await call.page.evaluate(`(() => {
    window.__apparitionSelftestResults = [];
    window.overseer.control.onMessage(raw => {
      const message = JSON.parse(raw);
      const event = message.event;
      if (message.type !== "event" || message.replay ||
          event?.sessionId !== ${JSON.stringify(call.sessionId)}) return;
      const text = event.type === "TaskCompleted" ? event.payload.summary
        : event.type === "TaskDisplay" || event.type === "AssistantTurnFinal" ? event.payload.text
        : undefined;
      if (typeof text === "string")
        window.__apparitionSelftestResults.push({ text, rowId: event.eventId, at: Date.now() });
    });
    if (document.querySelector("#chat-drawer-toggle")?.getAttribute("aria-expanded") !== "true")
      document.querySelector("#chat-drawer-toggle").click();
  })()`);

  const turn = async (beat: string, text: string) => {
    const result = await call.say(text);
    steps.push({ beat, ...result });
    check(
      normalize(result.caller) && normalize(result.assistant),
      "Missing GPT-Live caller or assistant transcript",
    );
    return result;
  };

  const show = await turn(
    "show",
    `I’m near ${location}. Show me three nearby restaurants in this chat. Please look up real places.`,
  );
  const sceneResults = () =>
    call.page.evaluate<Array<{ text: string; rowId: string }>>(
      `window.__apparitionSelftestResults.filter(row => row.at >= ${show.startedAt})`,
    );
  const sceneId = await until("one new Apparition UUID from this call", timeoutMs, async () => {
    const ids = markerIds((await sceneResults()).map((row) => row.text));
    check(ids.length <= 1, "The restaurant request returned several different scene UUIDs");
    return ids[0];
  });
  const sceneKey = crypto.randomUUID();
  const readState = async () => {
    const result = await call.page.evaluate<{ available: boolean; body?: unknown }>(
      `window.overseer.plugins.apparition(${JSON.stringify({ id: sceneId })}, ${JSON.stringify(sceneKey)})`,
    );
    if (!result.available)
      throw new Error("Authenticated scene_state is unavailable to this desktop call");
    const state = apparitionStateSchema.parse(result.body);
    check(
      "scene" in state && state.id === sceneId,
      "Expected full state for the original Apparition UUID",
    );
    return state;
  };
  const renderedScene = (
    beat: string,
    since: number,
    when: (state: Scene) => boolean,
    expected?: Scene,
  ) =>
    until(
      `the desktop to draw the authenticated scene after ${beat}`,
      timeoutMs,
      async () => {
        const results = await sceneResults();
        check(
          markerIds(results.map((row) => row.text)).every((id) => id === sceneId),
          "A follow-up returned a different Apparition scene UUID",
        );
        const rows = results
          .filter((row) => markerIds([row.text]).includes(sceneId))
          .map((row) => row.rowId);
        const state = await readState();
        if (expected)
          check(
            state.scene.items.length === expected.scene.items.length &&
              state.scene.items.every((item, index) => {
                const prior = expected.scene.items[index];
                return prior?.id === item.id && prior.title === item.title;
              }),
            "The original restaurant cards changed mid-call",
          );
        if (!when(state)) return undefined;
        const sample = await call.page.evaluate<Render | null>(`(() => {
        const rows = ${JSON.stringify(rows)};
        const group = [...document.querySelectorAll('#timeline .chat-scene')].findLast(scene =>
          rows.includes(scene.closest("[data-row-id]")?.getAttribute("data-row-id")));
        if (!group) return null;
        group.scrollIntoView({ block: "center", behavior: "instant" });
        const cards = [...group.querySelectorAll('.chat-scene-items button')]
          .map(button => {
            const box = button.getBoundingClientRect();
            const x = box.x + box.width / 2;
            const y = box.y + box.height / 2;
            return {
              itemId: button.getAttribute('data-scene-item') ?? undefined,
              title: button.querySelector('strong')?.textContent ?? "",
              selected: button.getAttribute("aria-pressed") === "true",
              left: box.left,
              x, y,
              clickable: !button.disabled && button.contains(document.elementFromPoint(x, y)),
            };
          });
        return { cards, observedAt: Date.now() };
      })()`);
        const draw = sample && desktopCards(state, sample);
        if (!draw || draw.observedAt < since) return undefined;
        steps.push({
          beat,
          id: state.id,
          revision: state.revision,
          selected: state.scene.selected,
          draw,
        });
        return { state, ...draw };
      },
      2_000,
    );

  try {
    const shown = await renderedScene("show draw", show.startedAt, () => true);
    if (verifyPlaces) {
      const area = await resolveArea(location);
      check(area, "Unable to verify search origin");
      const places = await voicePlaceChoices("amenity:restaurant", area);
      const matches = shown.state.scene.items.map((item) =>
        places.results.find((p) => normalize(p.title) === normalize(item.title)),
      );
      steps.push({
        beat: "independent nearby lookup",
        source: places.source,
        at: places.observedAt,
        matches,
      });
      check(matches.every(Boolean), "Not all three places matched current nearby results");
    }
    check(!shown.state.scene.selected, "The scene began with an unsolicited selection");
    let beforeSelection = shown;
    if (tv) {
      const move = await turn("desktop move request", desktopMove);
      checkDesktopMoveReply(move.assistant);
      beforeSelection = await renderedScene(
        "inline draw after move request",
        move.startedAt,
        (state) => state.revision >= shown.state.revision && !state.scene.selected,
        shown.state,
      );
    }
    const [leftCard, nextCard] = beforeSelection.cards.toSorted((a, b) => a.left - b.left);
    check(
      leftCard && nextCard && leftCard.left < nextCard.left,
      "There is no unique leftmost rendered card",
    );
    const voice = await turn("voice selection", apparitionLines.left);
    const left = await renderedScene(
      "voice draw",
      voice.startedAt,
      (state) =>
        state.revision > beforeSelection.state.revision && state.scene.selected === leftCard.id,
      shown.state,
    );
    const next = left.cards.find((card) => card.id !== leftCard.id)!;
    const touchStartedAt = Date.now();
    await call.page.click(next.x, next.y);
    const touched = await renderedScene(
      "touch draw",
      touchStartedAt,
      (state) => state.revision > left.state.revision && state.scene.selected === next.id,
      shown.state,
    );
    const followup = await turn("touch follow-up", "Which restaurant did I just click?");
    check(
      normalize(followup.assistant).includes(normalize(next.title)),
      "The spoken response did not identify the restaurant selected by touch",
    );
    const checkSource = (beat: string, since: number) =>
      renderedScene(
        `${beat} desktop draw`,
        since,
        (state) => {
          check(
            state.revision === touched.state.revision && state.scene.selected === next.id,
            "The original desktop selection or revision changed after the click",
          );
          return true;
        },
        shown.state,
      );
    await checkSource("follow-up", followup.startedAt);
    if (tv) {
      await runDesktopTvLab({
        ...tv,
        state: touched.state,
        sceneStartedAt: show.startedAt,
        steps,
        speak: turn,
        checkSource,
        timeoutMs,
        recoveryQuietMs: 2_000,
      });
    }
    evidence.status = tv ? "transcript-review-required" : "desktop-checks-passed";
  } finally {
    await call.page.evaluate(
      `window.overseer.plugins.cancelApparition(${JSON.stringify(sceneKey)})`,
    );
  }
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const { location, selftestArgs, tvLab, labDirectory } = parseApparitionArgs(args);
  const selected = parseVoiceSelftestOptions(selftestArgs, true);
  check(
    selected.apparitionLab === labDirectory,
    "The isolated daemon must recognize --apparition-lab",
  );
  if (!labDirectory && (!selected.seedPluginsFrom || !selected.seedPlugins.includes("apparition")))
    throw new Error(
      "Supply --seed-plugins-from <plugin-state directory> and --seed-plugin apparition",
    );
  const tv =
    tvLab && labDirectory
      ? {
          scenario: tvLab,
          lab: tvLabClient(await readFile(join(labDirectory, "apparition.jwt"), "utf8")),
        }
      : undefined;
  if (tv)
    check(
      (await tv.lab.read()).tvAvailable,
      "Expected the fixture TV to be available before the call",
    );
  const { report } = await placeCall(["--no-live-context", ...selftestArgs], undefined, (call) =>
    runDesktop(call, location, selected.turnTimeoutMs, tv, Boolean(labDirectory)),
  );
  if (report.error) process.exitCode = 1;
  else if (tv)
    console.log(
      "Desktop checks and fixture TV checks passed. Review the spoken replies in the report.",
    );
  else
    console.log(
      "Desktop Apparition checks passed. Maps, venue provenance and TV remain unverified.",
    );
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
