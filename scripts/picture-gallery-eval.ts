/** Three typed requests to an isolated daemon. Only --live uses a real chat model.
 * The phone, camera roll and both picture providers are local in either mode.
 */
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { until } from "../packages/test-support/src/index.ts";
import { HEIC_PHOTO } from "../apps/control/src/photo-fixture.ts";
import { inventedFiles } from "./phone-files-fixture.ts";
import { labPhone } from "./lab-phone.ts";
import { startModelStandIn, toolCall } from "./lab-model-stand-in.ts";
import { spendDesk } from "./lab-spend-gate.ts";
import { labDatabase } from "./lab-wall.ts";
import { localIso, openLab, zoneAt } from "./live-awareness-lab.ts";
import { meterCalls } from "./voice-spend.ts";

const mode = process.argv[2];
if (mode !== "--rehearse" && mode !== "--live") throw new Error("Choose --rehearse or --live.");
if (mode === "--live" && !process.env.OVERSEER_VOICE_PURPOSE)
  throw new Error("Set OVERSEER_VOICE_PURPOSE.");
const scratch = await mkdtemp(join(tmpdir(), "gallery-lab-"));
const zone = zoneAt(15);
const turns = [
  "Retouch and enhance today's pictures.",
  "Save 1 and 3.",
  "Edit today's photos with a warmer look and save them directly.",
];
const paths = [
  "DCIM/Camera/IMG_101.jpg",
  "DCIM/Camera/IMG_102.heic",
  "DCIM/Camera/IMG_103.jpg",
  "Pictures/Screenshots/Screen.jpg",
  "Pictures/Messages/Received.jpg",
  "DCIM/Camera/IMG_099.jpg",
];
const [door, screen, boat] = (await inventedFiles()).filter((f) => f.type.startsWith("image/"));
const scenes = [door, undefined, boat, screen, door, boat];
const files = await Promise.all(
  paths.map(async (path, i) => ({
    path,
    type: i === 1 ? "image/heic" : "image/jpeg",
    minutesAgo: i === 5 ? 1440 : 10 + i * 20,
    // Use distinct scenes so the model can also judge near-duplicates. Drop the
    // fixture's original EXIF dates, since this gallery has its own clock.
    bytes: i === 1 ? HEIC_PHOTO : await new Bun.Image(scenes[i]!.bytes).jpeg().buffer(),
  })),
);
const model = mode === "--rehearse" ? await startModelStandIn(scratch) : undefined;
let turn = 0,
  step = 0;
let job: string | undefined;
if (model)
  model.script(() => {
    const { tools, toolOutputs } = model.requests.at(-1)!;
    if (!tools.includes("edit_pictures")) return "Done.";
    if (turn === 1 && step === 0) {
      step++;
      return [toolCall("picture_settings", { job, save_to_gallery: [1, 3] })];
    }
    if (turn !== 1 && step === 0) {
      step++;
      return [
        toolCall("find_phone_files", {
          type: "picture",
          folder: "DCIM/Camera",
          after: localIso(zone, "00:00"),
          before: localIso(zone, "00:00", 1),
          by: "taken",
        }),
      ];
    }
    if (turn !== 1 && step === 1) {
      const originals = [...new Set(toolOutputs.join("\n").match(/phone-file:[\w/-]+/gu))].slice(
        -3,
      );
      if (originals.length !== 3) return "No camera originals.";
      step++;
      return [
        toolCall("edit_pictures", {
          files: originals,
          prompt: "Enhance the lighting.",
          adjustments: { exposure: turn === 2 ? 0.35 : 0.15 },
          save_to_gallery: turn === 2,
        }),
      ];
    }
    return "Done.";
  });
const phone = labPhone([], files, zone);
const meter = model ? undefined : meterCalls({ limitUsd: 2, usd: 0.3 });
const desk: ReturnType<typeof spendDesk> = spendDesk({
  left: () => meter?.left() ?? 0,
  alone: meter?.alone,
  changed: () => {
    if (!meter) return;
    const held = desk.held();
    meter.add(
      "other",
      desk.spent.openaiUsd + desk.spent.otherUsd + held.openaiUsd + held.otherUsd - meter.usd,
    );
  },
  refused: (why) => {
    if (!model) console.error(why);
  },
});
try {
  const lab = await openLab({
    root: scratch,
    evidence: join(scratch, "evidence"),
    standalone: true,
    personaId: "sky",
    zone,
    pushes: phone.pushes,
    spend: desk,
    modelStandIn: model,
    preload: "picture-lab-preload.ts",
    day: {
      notes: { home: "", now: "# Now\n", groceries: "", shopping: "", reference: "" },
      calendar: [],
      memories: [],
      chats: [],
      messages: [],
    },
    before(database) {
      writeFileSync(
        join(dirname(database), "pictures.json"),
        JSON.stringify({
          revision: 1,
          create: "openai",
          edit: "openai",
          quality: "auto",
          openaiSize: "auto",
          googleSize: "auto",
          openaiKey: "local-fixture",
          googleKey: "local-fixture",
        }),
        { mode: 0o600 },
      );
    },
  });
  try {
    await phone.share(lab);
    const chat = await lab.chat();
    const displays = () => {
      using database = labDatabase(join(lab.home, "ledger.sqlite"));
      return database
        .query<{ id: string; name: string }, []>(
          `SELECT asset.value ->> '$.id' AS id, asset.value ->> '$.title' AS name
           FROM session_events e, json_each(e.envelope_json,'$.payload.assets') asset
           WHERE e.event_type='TaskDisplay' AND asset.value ->> '$.id' LIKE 'picture-%'
           ORDER BY e.created_at, e.sequence`,
        )
        .all();
    };
    const completions = () => {
      using database = labDatabase(join(lab.home, "ledger.sqlite"));
      return database
        .query<{ n: number }, []>(
          `SELECT COUNT(*) AS n FROM session_events e JOIN session_events done
           ON e.envelope_json ->> '$.taskId' = done.envelope_json ->> '$.taskId'
         WHERE e.event_type = 'TaskAccepted'
           AND e.envelope_json ->> '$.payload.wake.from' = 'Picture Studio'
           AND done.event_type IN ('TaskCompleted', 'TaskFailed', 'TaskCancelled')`,
        )
        .get()!.n;
    };
    for (const text of turns) {
      step = 0;
      const before = completions();
      const count = displays().length;
      const previous = phone.receipts.length;
      const { askedAt, outcome, declined } = await chat.send({ text });
      await lab.workOver();
      const calls = lab.callsSince(askedAt);
      console.log({ text, outcome, tools: calls.map((c) => c.name) });
      if (declined.length) throw new Error("Unexpected confirmation");
      if (turn !== 1 && calls.some((c) => c.name === "edit_pictures")) {
        await until(() => displays().length >= count + 3, "three picture cards", {
          intervalMs: 100,
        });
        // The last card precedes the event turn that lets the owner know.
        await until(() => completions() > before, "picture completion turn", { intervalMs: 100 });
        await lab.workOver();
      }
      const cards = displays().slice(count);
      const saved = phone.receipts.slice(previous);
      console.log({
        shown: cards.map((c) => [c.id.split("-").at(-1), c.name]),
        saved,
        answers: lab
          .forTheOwner()
          .messages.filter((m) => m.at >= askedAt)
          .map((m) => m.text),
      });
      if (turn !== 1) {
        if (
          cards.length !== 3 ||
          !["101", "102", "103"].every((n) => cards.some((c) => c.name.startsWith("IMG_" + n)))
        )
          throw new Error("Wrong set of camera photos shown");
        job = cards[0]!.id.slice("picture-".length, -2);
      }
      if (turn === 0 && saved.length) throw new Error("Saved without being asked");
      if (turn === 1) {
        const expected = cardsForSelection(displays());
        if (
          saved.length !== 2 ||
          !expected.every((name) =>
            saved.some((path) => path.startsWith("Pictures/Overseer/" + name)),
          )
        )
          throw new Error("Wrong gallery selection");
      }
      if (
        turn === 2 &&
        (saved.length !== 3 ||
          !["101", "102", "103"].every((n) =>
            saved.some((path) => path.startsWith("Pictures/Overseer/IMG_" + n)),
          ))
      )
        throw new Error("Missing direct saves");
      turn++;
    }
    await chat.close();
  } finally {
    await lab.close();
  }
} finally {
  desk.close();
  meter?.end();
  model?.stop();
  await phone.close();
  await rm(scratch, { recursive: true, force: true });
}
function cardsForSelection(cards: { id: string; name: string }[]) {
  return cards
    .filter((c) => c.id.endsWith("-1") || c.id.endsWith("-3"))
    .map((c) => c.name.split(".")[0]!);
}
