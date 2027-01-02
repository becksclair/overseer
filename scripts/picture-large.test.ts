import { test, expect, onTestFinished } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { png } from "../apps/control/src/png-fixture.ts";
import { saveChatMedia, copyForSharing } from "../apps/desktop/src/chat-media.ts";
import { AndroidHandoffs } from "../apps/control/src/android-handoffs.ts";
import { toolService } from "../apps/control/src/control-service-fixture.ts";
import { PhoneFiles } from "../apps/control/src/phone-files.ts";
import { picturePath } from "../apps/control/src/picture-files.ts";
import { makePicture } from "../apps/control/src/picture-render.ts";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

for (const provider of ["openai", "google"] as const) {
  test(
    provider + " full-size PNG survives a restart, download, sharing and transfer to the gallery",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "picture-delivery-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const google = provider === "google";
      // The large ancillary chunk also catches a silent re-encode.
      const original = google
        ? png(8192, 8192, { prIv: Buffer.alloc(35 * 1024 * 1024) })
        : png(3840, 2160, { prIv: Buffer.alloc(8 * 1024 * 1024) });
      if (google) expect(original.length).toBeGreaterThan(32 * 1024 * 1024);
      const expected = digest(original);
      const id = "picture-" + crypto.randomUUID() + "-1";
      const path = picturePath(root, "large", id)!;
      const result = await makePicture(
        {
          path,
          provider,
          prompt: "A poster",
          quality: "max",
          size: google ? "8K" : "3840x2160",
          references: [],
          key: "fixture",
          models: [],
        },
        async () => {
          const data = original.toString("base64");
          return Response.json(
            google
              ? { steps: [{ type: "model_output", content: [{ type: "image", data }] }] }
              : { data: [{ b64_json: data }] },
          );
        },
      );
      expect(result.notes).toEqual([]);
      let phone!: PhoneFiles;
      let gallery: string | undefined;
      await using control = toolService((ledger) => {
        phone = new PhoneFiles(ledger.database, undefined, async (device) => {
          const [request] = phone.accept(device, { revision: 2, files: "on", photos: "on" })!;
          if (request?.kind !== "save") return;
          const bytes = phone.contentFor(device, request.id)!;
          if (request.place === "gallery") gallery = digest(bytes);
          phone.answer(device, {
            id: request.id,
            kind: "saved",
            file: {
              id: 5,
              name: request.name,
              bytes: bytes.length,
              type: request.mime,
              folder: "Pictures",
            },
          });
        });
        return { attachmentRoot: root, phoneFiles: phone };
      }, "Save the poster");
      await control.connect("large", "desktop");
      const { deviceId } = control.ledger.androidDevices()[0]!;
      new AndroidHandoffs(control.ledger.database).register(deviceId, deviceId);
      phone.accept(deviceId, { revision: 1, files: "on", photos: "on" });
      const url = "http://127.0.0.1:" + control.service.port + "/v1/sessions/large/assets/" + id;
      const preview = await fetch(url, { headers: { "X-Overseer-Display": "webp" } });
      expect(preview.headers.get("content-type")).toBe("image/webp");
      expect(
        (await new Bun.Image(await preview.arrayBuffer()).metadata()).width,
      ).toBeLessThanOrEqual(1440);
      const media = { url, title: "Poster.png" };
      for (const save of [saveChatMedia, copyForSharing]) {
        const file = await save(fetch, media, root);
        expect(digest(await Bun.file(file).bytes())).toBe(expected);
      }
      const saved = await control.service.attachments.submitted("large", id);
      const receipt = await phone.save(
        [{ name: saved!.filename, mime: saved!.mime, bytes: saved!.bytes }],
        { to: "gallery" },
      );
      expect(receipt.files[0]?.saved).toBe(true);
      expect(gallery).toBe(expected);
    },
  );
}
