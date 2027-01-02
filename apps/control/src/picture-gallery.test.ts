import { expect, test, onTestFinished } from "bun:test";
import { until } from "@overseer/test-support";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AndroidHandoffs } from "./android-handoffs.ts";
import { toolService } from "./control-service-fixture.ts";
import { PhoneFiles } from "./phone-files.ts";
import { decodesHeic, HEIC_PHOTO, sharp } from "./photo-fixture.ts";
import { PictureSettingsStore } from "./picture-settings.ts";
import { PictureStudio, type PictureReport } from "./picture-studio.ts";

const takenAt = "2027-01-02T09:00:00.000Z";
const dateTag = "2027:01:02 10:00:00";
const before = "2027-01-03T00:00:00+01:00";
const after = "2027-01-02T00:00:00+01:00";

type Query = NonNullable<ReturnType<PhoneFiles["accept"]>>[number];

test.skipIf(!sharp)(
  "camera originals to chat, later selection across sessions, and a direct gallery batch",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "test-gallery-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const originals = await Promise.all(
      Array.from({ length: 25 }, async (_, i) => {
        const heic = decodesHeic && i === 2;
        const size = i === 0 ? 3464 : 64;
        const bytes = heic
          ? HEIC_PHOTO
          : await sharp!({
              create: {
                width: size,
                height: size,
                channels: 3,
                background: { r: 120, g: 30 + i, b: 80 },
              },
            })
              .withExif({ IFD2: { DateTimeOriginal: dateTag, OffsetTimeOriginal: "+01:00" } })
              .jpeg()
              .toBuffer();
        const file = {
          id: i + 1,
          name: "IMG_" + (i + 1) + (heic ? ".heic" : ".jpg"),
          bytes: bytes.length,
          type: heic ? "image/heic" : "image/jpeg",
          takenAt: i === 24 ? "2027-01-01T22:59:59Z" : takenAt,
          addedAt: takenAt,
          folder:
            i === 22 ? "Pictures/Screenshots" : i === 23 ? "Pictures/Messages" : "DCIM/Camera",
        };
        return { file, bytes };
      }),
    );
    const gallery = new Map<string, Buffer>();
    const groups: number[] = [];
    const observed = new Set<string>();
    const requests: number[] = [];
    let revision = 0;
    let phone!: PhoneFiles;
    let wake!: () => Promise<void>;
    let report = Promise.withResolvers<PictureReport>();
    await using control = toolService((ledger) => {
      phone = new PhoneFiles(ledger.database, undefined, () => wake());
      return {
        phoneFiles: phone,
        pictureSettings: new PictureSettingsStore(root, "fixture"),
        attachmentRoot: root,
        onPicturesCompleted: (result) => report.resolve(result),
      };
    }, "Retouch and enhance today's pictures");
    const device = control.ledger.androidDevices()[0]!.deviceId;
    new AndroidHandoffs(control.ledger.database).register(device, "fixture");
    const poll = () => phone.accept(device, { revision: ++revision, photos: "on", files: "on" })!;
    poll();
    const reply = async (q: Query) => {
      const { id } = q;
      if (q.kind === "find") {
        const files = originals
          .map((x) => x.file)
          .filter((f) => Date.parse(f.takenAt) >= q.after! && Date.parse(f.takenAt) < q.before!);
        phone.answer(device, {
          id,
          kind: "found",
          files,
          total: files.length,
          left: 0,
          placesHidden: false,
        });
      } else if (q.kind === "open") {
        requests.push(q.file);
        if (q.file === 6) return phone.answer(device, { id, kind: "failed", why: "gone" });
        const { file, bytes } = originals[q.file - 1]!;
        await phone.download(
          device,
          id,
          { file, shown: q.whole ? "whole" : "picture", mime: file.type },
          new Request("http://phone.test", { method: "PUT", body: new Uint8Array(bytes) }),
        );
      } else if (q.kind === "save") {
        const bytes = Buffer.from(phone.contentFor(device, id)!);
        if (q.place === "gallery") gallery.set(q.name, bytes);
        phone.answer(device, {
          id,
          kind: "saved",
          file: {
            id: gallery.size + 100,
            name: q.name,
            type: q.mime,
            folder: "Pictures/Overseer",
            bytes: bytes.length,
          },
        });
      }
    };
    // No polling while the phone sleeps. A push wakes it to fetch the queue.
    wake = async () => {
      const fresh = poll().filter((q) => !observed.has(q.id));
      fresh.forEach((q) => observed.add(q.id));
      if (fresh.some((q) => q.kind === "save")) groups.push(fresh.length);
      for (const q of fresh) await reply(q);
    };
    const { messages } = await control.connect("chat", "android");
    const invoke = async (session: string, name: string, args: object) => {
      const result = await control
        .offered(session)
        .invoke(name, args, { toolCallId: crypto.randomUUID() });
      if (!result || typeof result !== "object" || !("data" in result))
        throw new Error(JSON.stringify(result));
      return result.data as {
        files: { file: string; folder: string }[];
        job: string;
        jobs: { job: string }[];
        results: PictureReport["results"];
        running: boolean;
      };
    };
    const found = await invoke("chat", "find_phone_files", {
      type: "picture",
      by: "taken",
      after,
      before,
    });
    expect(found.files).toHaveLength(24);
    const files = found.files.filter((f) => f.folder === "DCIM/Camera").map((f) => f.file);
    const edit = { files, adjustments: { exposure: 0.2 } };
    const { job } = await invoke("chat", "edit_pictures", edit);
    const done = await report.promise;
    expect(done.results).toHaveLength(22);
    expect(done.results[5]).toMatchObject({ number: 6, error: expect.stringContaining("phone") });
    expect(done.results.filter((r) => "file" in r)).toHaveLength(21);
    expect(new Set(requests)).toEqual(new Set(Array.from({ length: 22 }, (_, i) => i + 1)));
    await until(
      () =>
        messages.filter((m) => m.event?.type === "TaskDisplay" && m.event.payload.assets.length)
          .length === 21,
    );
    expect(gallery.size).toBe(0);
    control.finish("chat");
    await control.connect("later", "desktop");
    const recent = await invoke("later", "picture_settings", { recent: true });
    expect(recent.jobs[0]?.job).toBe(job);
    await until(async () => !(await invoke("later", "picture_settings", { job })).running);
    const selection = await invoke("later", "picture_settings", { job, save_to_gallery: [1, 3] });
    expect(gallery.size).toBe(2);
    expect(selection.results[0]).toMatchObject({ gallery: { saved: true } });
    expect(selection.results[1]).not.toHaveProperty("gallery");
    const full = gallery.get("IMG_1 (edited).jpg")!;
    expect((await sharp!(full).metadata()).width).toBe(3464);
    expect(full.includes(Buffer.from(dateTag))).toBe(true);
    if (decodesHeic) {
      const expected = await control.service.attachments.picture(
        "later",
        "picture-" + job + "-3",
        true,
      );
      expect(gallery.get(expected!.filename)?.equals(expected!.bytes)).toBe(true);
    }
    const single = selection.results[1]!;
    if (!("file" in single)) throw new Error("Missing second copy");
    report = Promise.withResolvers();
    await invoke("later", "edit_pictures", {
      files: [single.file],
      adjustments: { exposure: 0.1 },
      save_to_gallery: true,
    });
    expect((await report.promise).results[0]).toMatchObject({ gallery: { saved: true } });
    groups.length = 0;
    await invoke("later", "picture_settings", { job, save_to_gallery: "all" });
    expect(groups).toEqual([10, 10, 1]);
    gallery.clear();
    report = Promise.withResolvers();
    await invoke("later", "edit_pictures", {
      ...edit,
      files: files.slice(0, 3),
      save_to_gallery: true,
    });
    const direct = await report.promise;
    expect(direct.results.filter((r) => "gallery" in r && r.gallery?.saved)).toHaveLength(3);
    expect(gallery.size).toBe(3);
    expect(originals[0]!.bytes.equals(full)).toBe(false);

    const receipt = Bun.file(join(root, "picture-jobs", job + ".json"));
    await Bun.write(
      receipt,
      JSON.stringify({ ...(await receipt.json()), createdAt: "2027-01-02T10:00:00Z" }),
    );
    const restarted = new PictureStudio({
      store: new PictureSettingsStore(root, "fixture"),
      ledger: control.ledger.database.filename,
      attachments: control.service.attachments,
      phone,
      models: [],
      current: () => true,
      publish: () => {},
    });
    await restarted.resume();
    const restored = await restarted.invoke(
      { sessionId: "later", generation: 1, taskId: "next-day" },
      "picture_settings",
      { job, save_to_gallery: [4] },
    );
    if (!("results" in restored)) throw new Error("Missing job after restart");
    expect(restored.results[3]).toMatchObject({ gallery: { saved: true } });
    expect(gallery.has("IMG_4 (edited).jpg")).toBe(true);
    restarted.close();
  },
);
