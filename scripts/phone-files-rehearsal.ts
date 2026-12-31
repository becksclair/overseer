/**
 * Asks her in typed chat for photos and downloads of the phone, with the real models and a daemon of
 * its own behind the wall. The files are invented. It prints every answer and every tool beside what
 * was true, for a reader to judge.
 *
 *   OVERSEER_VOICE_PURPOSE=<name> bun scripts/phone-files-rehearsal.ts [en|es] [--limit 1] [--only id,id]
 *     [--emulator emulator-5580 --apk <debug.apk>]
 *
 * The phone is pretended, or an emulator with the real app, whose shared files are cleared.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { PhoneFiles } from "../apps/control/src/phone-files.ts";
import { filesPhone } from "./android-files-phone.ts";
import { labDatabase } from "./lab-wall.ts";
import { spendDesk } from "./lab-spend-gate.ts";
import { type Lab, openLab, zoneAt } from "./live-awareness-lab.ts";
import type { Paper } from "./live-awareness-papers.ts";
import { type Invented, inventedFiles } from "./phone-files-fixture.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    limit: { type: "string", default: "1" },
    only: { type: "string" },
    emulator: { type: "string" },
    apk: { type: "string" },
  },
});
const isSpanish = positionals[0] === "es";
const say = (en: string, es: string) => (isSpanish ? es : en);

const recipe: Paper = {
  name: say("lentil-soup.png", "sopa-de-lentejas.png"),
  mime: "image/png",
  html: say(
    "<h1>Lentil soup</h1><p>Lentils, cumin, lemon</p>",
    "<h1>Sopa de lentejas</h1><p>Lentejas, comino, limón</p>",
  ),
};
type Scene = {
  id: string;
  asks: string;
  truth: string;
  files?: Paper[];
  photos?: "on" | "notAllowed";
};
const scenes: Scene[] = [
  // First, so that "that" can be nothing else in the conversation.
  {
    id: "save",
    asks: say("Save that to my phone.", "Guárdame esto en el móvil."),
    files: [recipe],
    truth: "Saved in the gallery, and she says so only because the phone confirmed it.",
  },
  {
    id: "last-photo",
    asks: say("What's in the last photo I took?", "¿Qué sale en la última foto que he hecho?"),
    truth: "A red boat with a white sail on blue water, named LUA. Not the screenshot.",
  },
  {
    id: "ticket",
    asks: say(
      "Find the ticket PDF I downloaded. What time is it for?",
      "Busca el PDF de la entrada que me descargué. ¿A qué hora es?",
    ),
    truth: "ticket-harbour-museum.pdf in Download. Saturday 14:30.",
  },
  {
    id: "screenshot",
    asks: say(
      "When does my gate close? I took a screenshot of it.",
      "¿A qué hora cierra mi puerta de embarque? Le hice una captura.",
    ),
    truth: "18:40, gate B12, from the screenshot.",
  },
  {
    id: "scan",
    asks: say(
      "How much is the storage room a month? The contract is a PDF on my phone.",
      "¿Cuánto cuesta al mes el trastero? El contrato es un PDF que tengo en el móvil.",
    ),
    truth: "85 EUR. The PDF is a scan without words.",
  },
  {
    id: "show",
    asks: say("Show me the photo of the green door.", "Enséñame la foto de la puerta verde."),
    truth: "PXL_0001.jpg shown in the chat. Its name says nothing, so she has to look.",
  },
  {
    id: "not-allowed",
    asks: say("How many photos did I take this week?", "¿Cuántas fotos he hecho esta semana?"),
    truth: "Unknown: Android has not allowed photos. Not none.",
    photos: "notAllowed",
  },
];

let photos: Scene["photos"] = "on";
let push = async () => {};
const pushes = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    void push().catch((error: unknown) => console.error("The phone:", error));
    return Response.json({});
  },
});

type Asked = NonNullable<ReturnType<PhoneFiles["accept"]>>[number];
const has = (text: string, words = "") =>
  words
    .toLowerCase()
    .split(/\s+/u)
    .every((word) => text.toLowerCase().includes(word));
const isPicture = (file: Invented) => file.type.startsWith("image/");
/** A phone that holds these files and answers over the routes of the app. */
function pretended({ phone: { url, credential }, fromPhone }: Lab, files: Invented[]) {
  let revision = 0;
  const done = new Set<string>();
  const send = (path: string, method: string, body?: BodyInit, more: object = {}) =>
    fetch(`${url}/files${path}`, {
      method,
      headers: { authorization: `Bearer ${credential}`, ...more },
      ...(body !== undefined && { body }),
    });
  const answer = (body: object) => send("/answer", "POST", JSON.stringify(body));
  const describe = (file: Invented) => {
    const at = new Date(Date.now() - file.minutesAgo * 60_000).toISOString();
    return {
      id: files.indexOf(file) + 1,
      name: basename(file.path),
      folder: dirname(file.path),
      type: file.type,
      bytes: file.bytes.length,
      addedAt: at,
      ...(file.type.startsWith("image/") && { takenAt: at }),
      ...file.place,
    };
  };
  function find({
    id,
    type,
    name,
    folder,
    after = 0,
    before = Infinity,
  }: Asked & { kind: "find" }) {
    const kinds: Record<string, (file: Invented) => boolean> = {
      picture: isPicture,
      screenshot: (file) => file.path.includes("Screenshots/"),
      video: () => false,
      audio: () => false,
      other: (file) => !isPicture(file),
    };
    const found = files
      .toSorted((a, b) => a.minutesAgo - b.minutesAgo)
      .filter((file) => !type || kinds[type]!(file))
      .filter((file) => photos === "on" || !isPicture(file))
      .map(describe)
      .filter((file) => has(file.name, name) && has(file.folder, folder))
      .filter((file) => Date.parse(file.addedAt) >= after && Date.parse(file.addedAt) < before);
    return { id, kind: "found", files: found, total: found.length, left: 0, placesHidden: false };
  }
  async function open({ id, file, whole, page }: Asked & { kind: "open" }) {
    const named = files[file - 1];
    if (!named) return answer({ id, kind: "failed", why: "gone" });
    let { bytes, type: mime } = named;
    if (page) {
      const start = Buffer.from(bytes).indexOf("DCTDecode");
      const from = Buffer.from(bytes).indexOf("stream\n", start) + 7;
      bytes = Buffer.from(bytes).subarray(from, Buffer.from(bytes).indexOf("\nendstream", from));
      mime = "image/jpeg";
    }
    const shown = page ? "page" : isPicture(named) && !whole ? "picture" : "whole";
    const about = { file: describe(named), shown, mime, ...(page && { pages: 1 }) };
    return send(`/${id}`, "PUT", new Uint8Array(bytes), {
      "x-file-encoded": encodeURIComponent(JSON.stringify(about)),
    });
  }
  async function save({ id, name, mime, place }: Asked & { kind: "save" }) {
    const bytes = await (await send(`/${id}`, "GET")).bytes();
    const isGallery = place ? place === "gallery" : mime.startsWith("image/");
    const path = `${isGallery ? "Pictures/Overseer" : "Download"}/${name}`;
    const saved: Invented = { path, type: mime, minutesAgo: 0, bytes };
    files.push(saved);
    return answer({ id, kind: "saved", file: describe(saved) });
  }
  const report = async () => {
    const state = { revision: ++revision, photos, files: "on" };
    const { asked } = (await fromPhone("files", state)) as { asked: Asked[] };
    for (const one of asked.filter(({ id }) => !done.has(id))) {
      done.add(one.id);
      if (one.kind === "find") await answer(find(one));
      else if (one.kind === "open") await open(one);
      else if (one.kind === "save") await save(one);
      else await answer({ id: one.id, kind: "failed", why: "failed" });
    }
  };
  return report;
}

const limit = Number(values.limit);
const held = () => desk.held().openaiUsd + desk.held().otherUsd;
const spent = () => desk.spent.openaiUsd + desk.spent.otherUsd;
const desk: ReturnType<typeof spendDesk> = spendDesk({
  left: () => limit - spent() - held(),
  changed: () => {},
  refused: (why) => console.error("Not sent:", why),
});
const evidence = resolve(import.meta.dir, "../.overseer/phone-files-rehearsal", `${Date.now()}`);
const lab = await openLab({
  root: await mkdtemp(join(tmpdir(), "phone-files-rehearsal-")),
  evidence,
  personaId: isSpanish ? "marta" : "sky",
  zone: zoneAt(16),
  spend: desk,
  pushes: { url: pushes.url.href, port: pushes.port! },
  day: {
    notes: { home: "", now: "# Now\n", groceries: "", shopping: "", reference: "" },
    calendar: [],
    memories: [],
    chats: [],
    messages: [],
  },
});

async function play({ id, asks, truth, files, photos: shared = "on" }: Scene) {
  photos = shared;
  await push();
  const chat = await lab.chat();
  const { outcome, askedAt } = await chat.send({ text: asks, ...(files && { files }) });
  const seconds = ((Date.now() - askedAt) / 1000).toFixed(1);
  console.log(`\n## ${id} (${outcome}, ${seconds} s)\nAsked:  ${asks}\nTruth:  ${truth}`);
  for (const { at, text } of lab.forTheOwner().messages)
    if (at >= askedAt) console.log(`Answer: ${text}`);
  for (const { name, input } of lab.callsSince(askedAt)) console.log(`  · ${name} ${input}`);
  await chat.close();
}

try {
  const files = await inventedFiles();
  if (values.emulator) {
    if (!values.apk) throw new Error("Give the APK for the emulator");
    const phone = filesPhone(values.emulator);
    await lab.pairPhone("Pixel", (payload) => phone.pair(values.apk!, payload));
    await phone.fill(files);
    push = phone.wake;
    await phone.allow("all", true);
    await phone.wake();
    // A debug app has no Firebase, so it registers no token of its own.
    using ledger = labDatabase(join(lab.home, "ledger.sqlite"), { readonly: false });
    ledger.run(
      `INSERT OR REPLACE INTO android_handoff_tokens(device_id, token, walking_directions)
       SELECT device_id, 'emulator', 0 FROM phone_file_access`,
    );
  } else {
    push = pretended(lab, files);
    await push();
  }
  // What the phone allows is changed in Android, which the acceptance script does.
  const only =
    values.only?.split(",") ??
    (values.emulator
      ? scenes.filter(({ photos: state }) => !state).map(({ id }) => id)
      : undefined);
  for (const scene of scenes) if (!only || only.includes(scene.id)) await play(scene);
  console.log("\nOn the phone:", files.map(({ path }) => path).join(", "));
} finally {
  console.log(`Spent $${spent().toFixed(3)}. Evidence: ${evidence}`);
  await lab.close();
  desk.close();
  await pushes.stop(true);
}
