import { basename, dirname } from "node:path";
import { heicToJpeg, isHeic } from "../apps/control/src/heic.ts";
import type { PhoneFiles } from "../apps/control/src/phone-files.ts";
import type { Lab } from "./live-awareness-lab.ts";
import type { Invented } from "./phone-files-fixture.ts";

/** Whether Android lets the app see photos. */
export type Photos = "on" | "notAllowed";

type Asked = NonNullable<ReturnType<PhoneFiles["accept"]>>[number];
const has = (text: string, words = "") =>
  words
    .toLowerCase()
    .split(/\s+/u)
    .every((word) => text.toLowerCase().includes(word));
const isPicture = (file: Invented) => file.type.startsWith("image/");
/** A phone that holds these files and answers over the routes of the app. */
export function pretendedPhone(
  { phone: { url, credential }, fromPhone }: Pick<Lab, "phone" | "fromPhone">,
  files: Invented[],
  photos: () => Photos = () => "on",
  received?: (path: string) => void,
) {
  let revision = 0;
  const done = new Set<string>();
  // A file that has another time at each look is another file to the daemon, which opens neither.
  const since = new Map<Invented, number>();
  const send = (path: string, method: string, body?: BodyInit, more: object = {}) =>
    fetch(`${url}/files${path}`, {
      method,
      headers: { authorization: `Bearer ${credential}`, ...more },
      ...(body !== undefined && { body }),
    });
  const answer = (body: object) => send("/answer", "POST", JSON.stringify(body));
  const describe = (file: Invented) => {
    if (!since.has(file)) since.set(file, Date.now() - file.minutesAgo * 60_000);
    const at = new Date(since.get(file)!).toISOString();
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
      .filter((file) => photos() === "on" || !isPicture(file))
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
    // A phone draws what she looks at as a JPEG, whatever the file is.
    if (shown === "picture" && isHeic(bytes)) {
      bytes = Buffer.from(await heicToJpeg(bytes));
      mime = "image/jpeg";
    }
    const about = { file: describe(named), shown, mime, ...(page && { pages: 1 }) };
    return send(`/${id}`, "PUT", new Uint8Array(bytes), {
      "x-file-encoded": encodeURIComponent(JSON.stringify(about)),
    });
  }
  async function save({ id, name, mime, place }: Asked & { kind: "save" }) {
    const bytes = await (await send(`/${id}`, "GET")).bytes();
    const isGallery = place ? place === "gallery" : mime.startsWith("image/");
    const folder = isGallery ? "Pictures/Overseer" : "Download";
    const same = files.find(
      (file) => dirname(file.path) === folder && Buffer.from(file.bytes).equals(bytes),
    );
    received?.(same?.path ?? `${folder}/${name}`);
    if (same) return answer({ id, kind: "saved", file: describe(same), wasThere: true });
    const path = `${folder}/${name}`;
    const saved: Invented = { path, type: mime, minutesAgo: 0, bytes };
    files.push(saved);
    return answer({ id, kind: "saved", file: describe(saved) });
  }
  const report = async () => {
    const state = { revision: ++revision, photos: photos(), files: "on" };
    const { asked } = (await fromPhone("files", state)) as { asked: Asked[] };
    for (const one of asked) {
      // Another push can poll the same queue while the previous file is in flight.
      if (done.has(one.id)) continue;
      done.add(one.id);
      if (one.kind === "find") await answer(find(one));
      else if (one.kind === "open") await open(one);
      else if (one.kind === "save") await save(one);
      else await answer({ id: one.id, kind: "failed", why: "failed" });
    }
  };
  return report;
}
