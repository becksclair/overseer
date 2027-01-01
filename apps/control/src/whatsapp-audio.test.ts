import { afterEach, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { GIVE_UP_MS, until as waitUntil } from "@overseer/test-support";
import { Ledger } from "./ledger.ts";
import type { PortableMcpCallOutcome } from "./portable-mcp-pool.ts";
import { WhatsAppAudioReader } from "./whatsapp-audio.ts";
import { recordWhatsApp, whatsappUpdates, whatsAppForCall } from "./whatsapp-awareness.ts";

ownClock();

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).toReversed()) close();
});

const outcome = (
  data: unknown,
  extra: Partial<PortableMcpCallOutcome> = {},
): PortableMcpCallOutcome => ({
  trust: "untrusted",
  data,
  text: "",
  isError: false,
  durationMs: 1,
  ...extra,
});
const refused = (error: string, message: string) => outcome({ error, message }, { isError: true });
const spoken = (text: string) => outcome({ status: "complete" }, { text });

type Call = (tool: string, args: Record<string, unknown>) => PortableMcpCallOutcome;

function setup(call: Call) {
  const ledger = new Ledger(":memory:");
  const calls: Record<string, unknown>[] = [];
  const reader = new WhatsAppAudioReader({
    ledger,
    enabled: () => true,
    retryDelaysMs: [1, 1],
    call: async (tool, args) => {
      calls.push(args);
      return call(tool, args);
    },
  });
  cleanup.push(
    () => ledger.close(),
    () => reader.close(),
  );
  const item = () => ledger.phoneErrands.listInboxItems()[0]!;
  const until = async (status: string) => {
    await waitUntil(() => item().whatsappAudio?.transcript?.status === status, status);
    return item();
  };
  return { ledger, reader, calls, item, until };
}

const audioMessage = (voice_note: boolean) => ({
  id: "m1",
  chat_id: "dm",
  kind: "audio",
  time: new Date().toISOString(),
  from_me: false,
  attachment: { id: "att_1", kind: "audio", duration_seconds: 7, voice_note },
});

async function receive(ledger: Ledger, voiceNote = true) {
  const [update] = (await whatsappUpdates(
    async () => ({
      chats: [{ id: "dm", kind: "direct", name: "Nora" }],
      messages: [audioMessage(voiceNote)],
    }),
    { chat_id: "dm", chat_kind: "direct", kinds: ["message"] },
    new Date().toISOString(),
    AbortSignal.timeout(GIVE_UP_MS),
  ))!;
  recordWhatsApp(ledger, update!, false);
  return update!;
}

test("a voice note arrives as pending and gains its transcript without being reordered", async () => {
  const { ledger, reader, calls, item, until } = setup((_, args) =>
    args.job_id
      ? spoken("Nos vemos el jueves.")
      : outcome({ status: "pending", job_id: "job", retry_after_seconds: 0.01 }),
  );
  const delivery = await receive(ledger);
  expect(whatsAppForCall(delivery, "es-ES").summary).toBe("Nota de voz");
  expect(whatsAppForCall(delivery, "it-IT").summary).toBe("Messaggio vocale");
  const before = item();
  expect(before).toMatchObject({
    summary: "Voice note",
    whatsappAudio: { attachmentId: "att_1", seconds: 7, transcript: { status: "pending" } },
  });
  reader.start();
  const after = await until("complete");
  expect(after.whatsappAudio?.transcript).toEqual({
    status: "complete",
    text: "Nos vemos el jueves.",
  });
  expect(after.updatedAt).toBe(before.updatedAt);
  // Cloud transcription needs the owner's approval, so nothing here may ask for it.
  expect(calls).toEqual([{ attachment_id: "att_1", format: "transcript" }, { job_id: "job" }]);
});

test("the account that the connector adds to a transcript is no part of what was said", async () => {
  const label = { account: "own", account_label: "Personal" };
  const { ledger, reader, until } = setup(() =>
    outcome({ status: "ready", ...label }, { text: `Hello\n${JSON.stringify(label)}` }),
  );
  await receive(ledger);
  reader.start();
  expect((await until("complete")).whatsappAudio?.transcript).toEqual({
    status: "complete",
    text: "Hello",
  });
});

test("a busy connector is retried, while silence is reported once", async () => {
  let attempts = 0;
  const busy = setup(() => (++attempts < 3 ? refused("busy", "Busy.") : spoken("Hello")));
  await receive(busy.ledger);
  busy.reader.start();
  await busy.until("complete");
  expect(attempts).toBe(3);

  const silent = setup(() => refused("no_intelligible_speech", "No speech."));
  await receive(silent.ledger);
  silent.reader.start();
  expect((await silent.until("unavailable")).whatsappAudio?.transcript).toEqual({
    status: "unavailable",
    reason: "No speech.",
  });
  expect(silent.calls).toHaveLength(1);
});

test("audio saved before attachments were recorded is looked up", async () => {
  const { ledger, reader, item, until } = setup((tool) =>
    tool === "read_messages" ? outcome({ messages: [audioMessage(true)] }) : spoken("Hola"),
  );
  await receive(ledger);
  ledger.database.run(
    `UPDATE phone_inbox_items SET payload_json=
       json_set(json_remove(payload_json, '$.whatsappAudio'), '$.summary', 'Ana · audio')`,
  );
  expect(item().whatsappAudio).toBeUndefined();
  reader.start();
  expect(await until("complete")).toMatchObject({
    summary: "Ana · Voice note",
    whatsappAudio: { attachmentId: "att_1", transcript: { text: "Hola" } },
  });
});

test("other audio files play without a transcript, and only while in the inbox", async () => {
  const { ledger, reader, calls, item } = setup(() =>
    outcome("", { file: new TextEncoder().encode("OggS") }),
  );
  await receive(ledger, false);
  reader.start();
  const { itemId, summary, whatsappAudio } = item();
  expect(summary).toBe("Audio");
  expect(whatsappAudio).toEqual({ attachmentId: "att_1", seconds: 7 });

  expect((await reader.read(itemId)).toString()).toBe("OggS");
  await reader.read(itemId);
  expect(calls).toEqual([{ attachment_id: "att_1", format: "original" }]);

  const during = reader.read(itemId);
  ledger.phoneErrands.removeInboxItem(itemId);
  await expect(during).rejects.toThrow("no longer in the inbox");
  await expect(reader.read(itemId)).rejects.toThrow("no longer in the inbox");
});
