import { Database } from "bun:sqlite";
import { basename, dirname, join } from "node:path";
import { apparitionStateSchema } from "../packages/protocol/src/apparition.ts";
import { NEARBY_RADIUS_METERS } from "../apps/control/src/phone-places.ts";
import { readSnapshot } from "./android-apparition-evidence.ts";
import { labDatabase } from "./lab-wall.ts";
import { tvLabClient } from "./voice-apparition.ts";
import {
  check,
  runApparitionScenario,
  type ApparitionDriver,
  type ApparitionObservation,
} from "./voice-apparition-scenario.ts";
import { until } from "./voice-selftest.ts";

const lines = {
  show: "Por favor busca tres restaurantes cerca de la Puerta del Sol en Madrid y muéstrame los tres restaurantes con tarjetas sobre el mapa en este móvil.",
  move: "A ver, mueve las tarjetas para que pueda pulsar cómo llegar.",
  left: "Por favor, selecciona la tarjeta de la izquierda.",
  touch: "A ver, ¿qué restaurante acabo de tocar?",
  tv: "Por favor, pon estas mismas tres tarjetas en la tele del salón y deja el móvil de mando.",
  retry: "Ahora, vuelve a intentarlo en la tele del salón.",
};
const device = "emulator-5554";
const app = "com.heliasar.overseer.dev.scenelab";
const maps = "com.google.android.apps.maps";
const receiver = "dev.bex.skybifrost.scenelab.voice";
const tv = "fixture-tv";
const gesture = ["gesture", "pan", "12", "2388", "482", "-556", "550", "--settle"];
type Node = {
  label?: string;
  bundleId: string;
  selected: boolean;
  clickable: boolean;
  rect: { x: number; y: number; width: number; height: number };
  ref: string;
};

export function madridReceipts(db: Database, session: string) {
  const messages = db
    .query<{ payload: string }, [string]>(
      "SELECT payload FROM brain_transcript_entries WHERE voice_session_id=? AND kind='message' ORDER BY sequence",
    )
    .all(session);
  const scenes = new Set<string>();
  const places: ApparitionObservation["places"] = [];
  for (const { payload } of messages) {
    const { message } = JSON.parse(payload);
    if (!Array.isArray(message?.content)) continue;
    for (const part of message.content) {
      if (
        message.role === "assistant" &&
        part.type === "toolCall" &&
        part.name === "apparition_host" &&
        part.arguments?.command === "show"
      )
        scenes.add(part.arguments.id);
      if (
        message.role === "toolResult" &&
        message.toolName === "nearby_places" &&
        !message.isError &&
        part.type === "text"
      ) {
        const match =
          /^<untrusted_data_\w+ source="nearby_places">(.+)<\/untrusted_data_\w+>$/s.exec(
            part.text.trim(),
          );
        if (!match) continue;
        const data = JSON.parse(match[1]!);
        if (data.source === "OpenStreetMap via Photon") {
          for (const { id, title, distanceM } of data.results)
            places.push({
              id,
              title,
              distanceM,
              lookupId: message.toolCallId,
              at: data.observedAt,
            });
        }
      }
    }
  }
  check(scenes.size === 1, "Expected one phone scene UUID from the current call");
  return { id: [...scenes][0]!, places };
}

type MadridEvent = {
  session_id: string;
  created_at: string;
  event_type: string;
  source: string;
  text: string;
};
export function madridTurn(rows: MadridEvent[], sessionId: string, text: string) {
  check(
    rows.every((e) => e.session_id === sessionId),
    "Unexpected second call",
  );
  const user = rows.findLastIndex((e) => e.event_type === "UserTurnFinal");
  if (user < 0) return;
  const caller = rows
    .filter((e) => e.event_type === "UserTurnFinal")
    .map((e) => e.text)
    .join(" ");
  if (
    text === lines.show &&
    !["restaurante", "sol", "madrid", "mapa"].every((term) => caller.toLowerCase().includes(term))
  )
    return;
  const accepted = rows.findLastIndex((e) => e.event_type === "TaskAccepted");
  const complete = rows.findLastIndex((e) =>
    ["TaskCompleted", "TaskFailed", "TaskCancelled"].includes(e.event_type),
  );
  if (accepted > complete) return;
  const answer = rows
    .slice(Math.max(user, complete) + 1)
    .filter((e) => e.event_type === "AssistantTurnFinal" && e.source === "openai");
  if (answer.length) {
    if (text === lines.retry)
      check(
        /\b(?:intentarlo|int[eé]ntalo|reintenta|probar)\b/i.test(rows[user]!.text),
        "No explicit retry in the caller transcript",
      );
    return {
      caller,
      callerFinalAt: Date.parse(rows[user]!.created_at),
      assistant: answer.map((e) => e.text).join(" "),
    };
  }
}

export async function runMadrid(
  folder: string,
  database: string,
  lab: string,
  driver: string,
  signal: AbortSignal,
) {
  const bearer = (await Bun.file(join(lab, "apparition.jwt")).text()).trim();
  const fixture = tvLabClient(bearer);
  const report: Record<string, unknown> = {};
  const runId = basename(folder);
  using db = labDatabase(database);
  db.exec("PRAGMA busy_timeout=2000");
  const save = (name: string, data: unknown) =>
    Bun.write(join(folder, name + ".json"), JSON.stringify(data, null, 2));
  async function ui(...args: string[]) {
    const proc = Bun.spawn([driver, ...args, "--json"], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15000,
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code) throw new Error("Bound device " + args[0] + " failed: " + (err || out).slice(0, 350));
    return JSON.parse(out).data;
  }
  async function nodes(): Promise<Node[]> {
    return (await ui("snapshot", "--raw")).nodes;
  }
  async function read(name: "targets" | "inspect", id?: string) {
    const res = await fetch("http://127.0.0.1:49294/mcp", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: {
        authorization: "Bearer " + bearer,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "tools/call",
        id: 1,
        params: { name, arguments: id ? { id } : {} },
      }),
    });
    const data = ((await res.json()) as { result?: { structuredContent?: unknown } }).result
      ?.structuredContent;
    check(res.ok && data, "Missing lab " + name + " evidence");
    return data;
  }
  const devices = (await ui("devices")).devices;
  check(
    devices.some(
      (d: { id: string; kind: string; claimedBy?: { session: string } }) =>
        d.id === device &&
        d.kind === "emulator" &&
        d.claimedBy?.session === basename(dirname(driver)),
    ),
    "Use the driver bound to emulator-5554",
  );
  const { targets } = (await read("targets")) as { targets: { id: string }[] };
  check(
    targets.length === 1 && targets[0]?.id === tv && (await fixture.read()).tvAvailable,
    "Isolated fixture TV required",
  );
  await ui("open", app, "--relaunch");
  await ui("open", maps, "geo:40.4168,-3.7038?q=Puerta+del+Sol%2C+Madrid");
  const directions = await until("Puerta del Sol and Directions", 10000, async () => {
    const page = (await nodes()).filter((n) => n.bundleId === maps);
    return page.some((n) => n.label?.includes("Puerta del Sol"))
      ? page.find((n) => n.label === "Directions")?.rect
      : undefined;
  });
  const events = db.query<MadridEvent, [number]>(
    "SELECT session_id,created_at,event_type,json_extract(envelope_json,'$.source') AS source,json_extract(envelope_json,'$.payload.text') AS text FROM session_events WHERE sequence>? ORDER BY sequence",
  );
  let audio: ReturnType<typeof Bun.spawn> | undefined;
  let index = 0;
  let started = false;
  async function startAudio(line: string) {
    signal.throwIfAborted();
    const path = join(folder, String(++index));
    const child = Bun.spawn(
      [
        "uv",
        "run",
        "--script",
        "scripts/android-voice-audio.py",
        "--device",
        device,
        "--voice",
        "Mónica",
        "--rate",
        "149",
        "--say",
        line,
        "--ledger",
        database,
        "--output",
        path,
        "--timeout",
        "55",
        "--wait-for-result",
        ...(index === 1 ? [] : ["--active-call"]),
      ],
      { stdout: "inherit", stderr: "inherit", signal },
    );
    audio = child;
    await until("audio injection", 12000, async () => {
      signal.throwIfAborted();
      check(child.exitCode === null, "Audio driver stopped");
      return (await Bun.file(join(path, "audio-ready")).exists()) || undefined;
    });
  }
  try {
    await startAudio(lines.show);
    started = true;
    await ui(...gesture);
    const sessionId = await until("one session", 20000, () => events.all(0)[0]?.session_id);
    let showReply = "";
    let phoneDelivery: string | undefined;
    const observations: ApparitionObservation[] = [];
    let nextSelection: string | undefined;
    const adapter: ApparitionDriver = {
      async say(text) {
        const startedAt = Date.now();
        const seq = db
          .query<{ seq: number }, []>("SELECT coalesce(max(sequence),0) seq FROM session_events")
          .get()!.seq;
        if (text !== lines.show) await startAudio(text);
        const turnSoFar = () => madridTurn(events.all(seq), sessionId, text);
        await until("final spoken reply", 70000, async () => {
          signal.throwIfAborted();
          check(audio?.exitCode === null, "Speech injection ended early");
          if (!(await Bun.file(join(folder, String(index), "speech-injected")).exists())) return;
          return turnSoFar();
        });
        await Bun.write(join(folder, String(index), "result-ready"), "");
        check((await audio!.exited) === 0, "No audible response");
        const turn = turnSoFar();
        check(turn, "Incomplete caller or assistant response after audio settled");
        if (text === lines.show) showReply = turn.assistant;
        console.log("Settled", index, turn);
        return { ...turn, startedAt, endedAt: Date.now() };
      },
      async observe(beat, since) {
        signal.throwIfAborted();
        const { id, places } = madridReceipts(db, sessionId);
        const inspection = await until("rendered phone delivery", 6000, async () => {
          const data = (await read("inspect", id)) as {
            deliveries: {
              receiverId: string;
              deliveryId: string;
              status: string;
              renderedRevision: number;
            }[];
            revision: number;
            scene: { selected?: string };
          };
          if (nextSelection && data.scene?.selected !== nextSelection) return;
          const delivery = data.deliveries?.find(
            (d) => d.status === "rendered" && d.renderedRevision === data.revision,
          );
          if (delivery) return { data, delivery };
        }).catch(async (error) => {
          const snapshot = (await nodes())
            .filter((n) => n.bundleId === app || n.bundleId === receiver)
            .map(({ label, rect, bundleId }) => ({ label, rect, bundleId }));
          await save(beat + "-unconfirmed", {
            at: Date.now(),
            snapshot,
            inspection: await read("inspect", id),
          });
          throw error;
        });
        nextSelection = undefined;
        const state = apparitionStateSchema.parse(inspection.data);
        check(
          "scene" in state && state.id === id && state.scene.layout === "row",
          "Unexpected phone layout",
        );
        if (beat === "show") {
          const titles = state.scene.items.map((i) => i.title);
          await save("spoken-choices", { reply: showReply, titles });
          console.log("Review spoken choices against", titles);
        }
        const data = (await nodes())
          .filter(
            (n) => n.bundleId === receiver || (n.bundleId === maps && n.label === "Directions"),
          )
          .map(({ label, rect, selected, clickable, bundleId }) => ({
            label,
            rect,
            selected,
            clickable,
            bundleId,
          }));
        const at = Date.now();
        const snapshot = { at, data };
        await save(beat, { snapshot, inspection: inspection.data });
        const view = readSnapshot(
          snapshot,
          beat,
          state.title,
          state.scene.items.map((i) => i.title),
          beat === "show",
        );
        if (beat === "show") report.initialOverlap = view.overlapsDirections;
        check(
          JSON.stringify(view.direction) === JSON.stringify(directions),
          "Map viewport changed",
        );
        const items = view.tiles.map((tile) => {
          const item = state.scene.items.find((i) => i.title === tile.label)!;
          check(
            tile.selected === (item.id === state.scene.selected),
            "Phone selection differs from the scene",
          );
          return Object.assign({ id: item.id }, tile.rect);
        });
        const evidence =
          beat === "sharedTap" || beat === "retry"
            ? await until("TV selection redraw", 8000, async () => {
                signal.throwIfAborted();
                const latest = await fixture.read();
                await save(beat + "-tv", {
                  tvAttempts: latest.tvAttempts.filter((a) => a.id === id),
                  tvDraws: latest.tvDraws.filter((d) => d.id === id),
                });
                return latest.tvDraws.some(
                  (d) => d.id === id && d.revision === state.revision && d.at >= since,
                )
                  ? latest
                  : undefined;
              })
            : await fixture.read();
        const delivery = inspection.delivery.receiverId + "/" + inspection.delivery.deliveryId;
        phoneDelivery ??= delivery;
        check(phoneDelivery === delivery, "Phone receiver or delivery changed");
        // A move changes the local bounds without changing the server revision.
        // Identify each observed draw by its delivery, revision and measured rectangles.
        const receiptId = [delivery, state.revision, JSON.stringify(items)].join("/");
        const observation: ApparitionObservation = {
          runId,
          sessionId,
          observedAt: Date.now(),
          places,
          source: {
            hostId: receiver,
            receiptId,
            at,
            foregroundApp: "maps",
            interactive: true,
            directions,
            items,
            id,
            revision: state.revision,
            selected: state.scene.selected,
          },
          tvAvailable: evidence.tvAvailable,
          tvAttempts: evidence.tvAttempts.filter((a) => a.id === id),
          tvDraws: evidence.tvDraws
            .filter((d) => d.id === id)
            .map((d) => {
              check(d.playbackContinued, "Fixture playback interrupted");
              return Object.assign(d, { playbackContinued: true as const });
            }),
        };
        check(at >= since, "Observation predates action");
        observations.push(observation);
        await save("observations", observations);
        console.log(
          beat,
          state.revision,
          state.scene.selected,
          observation.tvAttempts.length,
          observation.tvDraws.length,
        );
        return observation;
      },
      readScene(id) {
        return read("inspect", id);
      },
      async tap({ x, y, itemId }) {
        signal.throwIfAborted();
        nextSelection = itemId;
        await ui("press", String(Math.round(x)), String(Math.round(y)), "--settle");
      },
      async setTvAvailable(available) {
        await fixture.setAvailable(available);
        if (available) await Bun.sleep(2000);
      },
    };
    await runApparitionScenario({
      scenario: "retry",
      runId,
      sessionId,
      lines,
      driver: adapter,
      report,
      fixture: {
        sourceHostId: receiver,
        tvHostId: tv,
        tvTargetId: tv,
        nearbyRadiusM: NEARBY_RADIUS_METERS,
        canSetTvAvailability: true,
      },
    });
    const { source } = observations.at(-1)!;
    const other = source.items.find((i) => i.id !== source.selected)!;
    const since = Date.now();
    await adapter.tap({
      id: source.id,
      revision: source.revision,
      itemId: other.id,
      x: other.x + other.width / 2,
      y: other.y + other.height / 2,
    });
    const after = await adapter.observe("sharedTap", since);
    checkSharedTap(source, other.id, since, after);
    report.sharedTap = after;
  } finally {
    if (audio?.exitCode === null) {
      audio.kill();
      await audio.exited;
    }
    await save("madrid", report);
    if (started) {
      const page = await nodes();
      let end = page.find((n) => n.bundleId === app && n.label === "End");
      if (!end && events.all(0).length) {
        await ui("gesture", "pan", "530", "5", "0", "1700", "450", "--settle");
        const shade = await nodes();
        if (shade.some((n) => n.label === "Overseer voice call"))
          end = shade.find((n) => n.label === "End call");
      }
      if (end) await ui("press", "@" + end.ref, "--settle");
      else console.warn("End control unavailable, stopping disposable daemon");
      await Bun.sleep(1800);
      if (
        (await nodes()).some(
          (n) => n.bundleId === "com.android.systemui" && n.label === "You're all caught up",
        )
      )
        await ui("back");
    }
  }
}

export function checkSharedTap(
  source: ApparitionObservation["source"],
  selected: string,
  since: number,
  after: ApparitionObservation,
) {
  const update = after.tvAttempts[2];
  const draw = after.tvDraws[1];
  check(
    after.source.id === source.id &&
      after.source.revision > source.revision &&
      after.source.selected === selected &&
      after.tvAttempts.length === 3 &&
      update?.targetId === tv &&
      update.id === source.id &&
      update.revision === after.source.revision &&
      update.selected === selected &&
      update.outcome === "accepted" &&
      update.startedAt >= since &&
      after.tvDraws.length === 2 &&
      draw?.hostId === tv &&
      draw.id === source.id &&
      draw.attemptId === update.attemptId &&
      draw.at >= update.startedAt &&
      draw.selected === selected &&
      draw.revision === after.source.revision &&
      draw.playbackContinued,
    "No matching TV redraw after the phone tap",
  );
}
