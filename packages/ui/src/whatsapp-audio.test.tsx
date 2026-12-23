import { expect, mock, test } from "bun:test";
import type { PhoneInboxItem, WhatsAppAudio } from "@overseer/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { PhoneInboxItemCard } from "./phone-inbox.tsx";
import { clockTime, loudnessLevels, WhatsAppClips } from "./whatsapp-audio.tsx";

const item = (transcript?: WhatsAppAudio["transcript"]): PhoneInboxItem => ({
  itemId: "wa-1",
  kind: "whatsapp",
  priority: "normal",
  state: "unread",
  title: "WhatsApp · Nora",
  summary: "Voice note",
  whatsappAudio: { attachmentId: "att_1", seconds: 67, ...(transcript && { transcript }) },
  lockScreenSummary: "Message",
  actions: [],
  deepLink: "overseer://phone-inbox/wa-1",
  createdAt: "2026-12-23T10:00:00.000Z",
  updatedAt: "2026-12-23T10:00:00.000Z",
  expiresAt: "2099-01-01T00:00:00.000Z",
  dedupeKey: "wa-1",
});

const card = (transcript?: WhatsAppAudio["transcript"]) =>
  renderToStaticMarkup(
    <PhoneInboxItemCard item={item(transcript)} onLoadAudio={() => new Promise(() => {})} />,
  );

test("an audio message shows its player, length and transcript state", () => {
  const done = card({ status: "complete", text: "Nos vemos el jueves." });
  expect(done).toContain('aria-label="Play audio from WhatsApp · Nora"');
  expect(done).toContain("1:07");
  expect(done).toContain("Nos vemos el jueves.");
  expect(card({ status: "pending" })).toContain("Transcribing…");
  expect(card({ status: "unavailable", reason: "No speech." })).toContain(
    "No transcript. No speech.",
  );
  expect(card()).not.toContain("ranscri");
});

test("loudness covers the whole recording and scales to its peak", () => {
  const samples = new Float32Array(32_000).fill(0.1);
  samples.fill(0.4, 16_000);
  const levels = loudnessLevels(samples);
  expect(levels).toHaveLength(320);
  expect([levels[0], levels[159], levels[160], levels[319]]).toEqual([64, 64, 255, 255]);
  expect(loudnessLevels(new Float32Array())).toEqual(Array.from({ length: 320 }, () => 0));
  expect([0, 8.3, 59.6, 605].map(clockTime)).toEqual(["0:00", "0:08", "1:00", "10:05"]);
});

test("recordings are fetched once, retried after a failure and dropped with their item", async () => {
  let offline = true;
  const fetch = mock(async () => {
    if (offline) throw new Error("Offline");
    return new Uint8Array([1]);
  });
  const clips = new WhatsAppClips(fetch);
  await expect(clips.load(item())).rejects.toThrow("Offline");
  offline = false;
  const clip = await clips.load(item());
  expect(await clips.load(item())).toBe(clip);
  expect(fetch).toHaveBeenCalledTimes(2);

  clips.keep(new Set(["wa-1"]));
  expect(await clips.load(item())).toBe(clip);
  clips.keep(new Set());
  await clips.load(item());
  expect(fetch).toHaveBeenCalledTimes(3);
});
