import { expect, test } from "bun:test";
import { createCodeEar, misread, spelledOut, type CodeEar } from "./code-ear.ts";
import { FakeSocket } from "./gateway-fixture.ts";
import { OpenAiLiveGateway } from "./index.ts";

const spanish = (text: string) => spelledOut(text, "es-ES");

test("finds what was said one character at a time, and nothing else", () => {
  expect(spanish("Es el cero cero siete, cuatro cinco dos... uno ocho.")).toEqual(["00745218"]);
  expect(spanish("Erre e ese, guion, cuatro cero ocho ocho. Doble siete uno tres.")).toEqual([
    "40887713",
  ]);
  expect(spelledOut("It's K D, double five, oh six.", "en")).toEqual(["KD5506"]);
  for (const text of [
    "Son veinticuatro con noventa, IVA incluido.",
    "El jueves veinticuatro a las ocho y media, para dos o tres personas.",
    "Calle Mayor, cuarenta y cinco, segundo B.",
    "Mide sesenta por ochenta y cinco.",
  ])
    expect(spanish(text)).toEqual([]);
  for (const text of [
    "That's one hundred and twenty euros, at 10:30.",
    "One or two of us, on the 24th of December 2026.",
  ])
    expect(spelledOut(text, "en")).toEqual([]);
});

test("accepts a code however the listener writes it, and catches one digit gone wrong", () => {
  const code = ["33119004"];
  for (const heard of [
    "33119004",
    "331-190-04.",
    "tres tres uno uno nueve cero cero cuatro",
    "Doble tres, doble uno, nueve, doble cero, cuatro.",
    "treinta y tres, once, noventa, cero cuatro",
  ])
    expect(misread(code, heard, "es-ES")).toEqual([]);
  for (const heard of ["331-190-4", "3 3 1 1 9 0 0 0 4", "33119003", ""])
    expect(misread(code, heard, "es-ES")).toEqual(code);
  expect(
    misread(["612255577"], "Six twelve, twenty-five, fifty-five, seventy-seven", "en"),
  ).toEqual([]);
});

const hear = async (...answers: string[]) => {
  const models: unknown[] = [];
  const ear = createCodeEar({
    apiKey: "test-key",
    fetch: async (_url, { body }) => {
      models.push((body as FormData).get("model"));
      return Response.json({ text: answers[models.length - 1] });
    },
  });
  const slip = await ear({
    pcm: new Uint8Array(48),
    said: "cero cero siete, cuatro cinco dos, uno ocho",
    locale: "es-ES",
  });
  return { asked: models.length, slip };
};

test("needs two recognisers to miss a digit before it calls it a slip", async () => {
  expect(await hear("007 452 18")).toEqual({ asked: 1, slip: undefined });
  expect(await hear("0074518", "00745218")).toEqual({ asked: 2, slip: undefined });
  expect(await hear("0074518", "007 45 18")).toEqual({
    asked: 2,
    slip: { code: "00745218", heard: "007 45 18" },
  });
});

async function call(codeEar: CodeEar, isPhoneAuthLocked = () => false) {
  const socket = new FakeSocket();
  const gateway = new OpenAiLiveGateway({
    apiKey: "test-key",
    codeEar,
    isPhoneAuthLocked,
    timing: { codeEarQuietMs: 5, codeSlipWaitMs: 1_000 },
    onFunctionCall: () => {},
    fetch: async () =>
      Response.json({ session: { id: "live_codes" }, transport: { sdp: "v=0\r\nanswer" } }),
    socketFactory: async () => {
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
  });
  await gateway.createCall({
    voiceSessionId: "codes",
    sdp: "v=0\r\n",
    persona: { effectiveLiveInstructions: "Be concise.", voice: "marin", assistantName: "Kate" },
  });
  await Bun.sleep(5);
  const says = (text: string, start_ms = 1_000) => {
    const delta = Buffer.alloc(48 * 1_000, 1).toString("base64");
    for (let at = 0; at < 3_000; at += 1_000)
      socket.emit({ type: "session.output_audio.delta", delta, start_ms: at, end_ms: at + 1_000 });
    socket.emit({
      type: "session.output_transcript.delta",
      event_id: crypto.randomUUID(),
      delta: text,
      start_ms,
      end_ms: 2_000,
    });
  };
  const corrections = () =>
    socket.sent.filter(({ type }) => type === "session.commentary.append").map((e) => e.content);
  return { gateway, socket, says, corrections };
}

test("has her put a misread code right, once, with what was heard", async () => {
  const clips: number[] = [];
  const line = await call(async ({ pcm }) => {
    clips.push(pcm.length / 48);
    return { code: "33119004", heard: "3311904" };
  });
  line.says("It's three three one, one nine zero, zero four.");
  await Bun.sleep(30);
  expect(clips).toEqual([1_800]);
  expect(line.corrections()).toHaveLength(1);
  expect(line.corrections()[0]).toContain('"3311904"');
  expect(line.corrections()[0]).toContain("33119004 (say it as: three three, one one nine");

  line.says("Three three one, one nine zero, zero four.", 1_100);
  await Bun.sleep(30);
  expect(line.corrections()).toHaveLength(1);
  line.gateway.closeAll();
});

test("does not listen to ordinary talk, or to a call that is still locked", async () => {
  let listened = 0;
  const ear: CodeEar = async () => {
    listened += 1;
    return undefined;
  };
  const open = await call(ear);
  open.says("Lunch is at half past two, for three people, about twenty euros each.");
  const locked = await call(ear, () => true);
  locked.says("Three three one, one nine zero, zero four.");
  await Bun.sleep(30);
  expect(listened).toBe(0);
  open.gateway.closeAll();
  locked.gateway.closeAll();
});
