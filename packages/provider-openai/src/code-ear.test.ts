import { expect, spyOn, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import {
  codesAsWritten,
  codesIn,
  createCodeEar,
  misread,
  writtenCodes,
  type CodeEar,
} from "./code-ear.ts";
import { FakeSocket } from "./gateway-fixture.ts";
import { OpenAiLiveGateway } from "./index.ts";

ownClock();

const codes = (text: string) => codesIn(text).map(({ signs }) => signs);

test("finds the codes and long numbers she says, and nothing else", () => {
  expect(codes("Es el cero cero siete, cuatro cinco dos... uno ocho.")).toEqual(["00745218"]);
  expect(codes("Erre e ese, guion, cuatro cero ocho.")).toEqual(["408"]);
  expect(codes("RES-408, or 612 345 678.")).toEqual(["408", "612345678"]);
  expect(codes("It's K D, double five, oh six.")).toEqual(["5506"]);
  expect(codes("Más tres cuatro, seiscientos doce, veinticinco, cincuenta y cinco.")).toEqual([
    "346122555",
  ]);
  expect(codesIn("Sí, es tres ce ge, cinco uno, siete siete, be cero. ¿Vale?")).toEqual([
    { signs: "351770", said: "tres ce ge, cinco uno, siete siete, be cero" },
  ]);
  for (const text of [
    "Son veinticuatro con noventa, IVA incluido. O mil doscientos cuarenta y nueve con cincuenta.",
    "El jueves veinticuatro a las ocho y media, para dos o tres personas.",
    "Calle Mayor, cuarenta y cinco, segundo B. Mide sesenta por ochenta y cinco.",
    "That's one hundred and twenty euros, at 10:30, or £1,249.50.",
    "One or two of us, on the 24th of December 2026.",
  ])
    expect(codes(text)).toEqual([]);
});

test("writes down a code as it was spoken", () => {
  for (const [said, ...written] of [
    ["The order number is three, zero zero zero, five five, eight six six.", "300055866"],
    ["Triple zero, four, then nine nine one", "0004"],
    ["trescientos... cero, cinco, cinco... ocho, seis, seis. ¿Correcto?", "300055866"],
    ["Cinco, uve doble, be, dos dos, cero tres, ka, siete.", "5WB2203K7"],
    ["Five W B, two two, zero three, K seven. It's 4006 6718.", "5WB2203K7", "40066718"],
    // The word a letter is spelled by counts for more than the letter.
    ["M for Mike, T for Delta, nine nine one four", "MD9914"],
    ["Eme de Madrid, de de Dinamarca, nueve, nueve, uno, cuatro. Repítemelo", "MD9914"],
    // "A" may be the letter or the start of "a ver".
    ["Ocho, dos, seis, uno. A ver", "8261"],
    ["Ocho, dos, seis, uno a ver", "8261A", "8261"],
    ["El pedido de 4567 a nombre de Clara", "D4567A", "D4567", "4567A", "4567"],
    ["Order ID 300055866, OK?", "ID300055866OK", "ID300055866", "300055866OK", "300055866"],
    ["erre e ese guion cuatro cuatro cero ocho", "RES4408"],
    ["cinco, be, i griega, dos dos, cero tres", "5BY2203"],
    ["doble uve uno dos tres", "W123"],
    ["Three zero zero, uh, zero five five, um, eight six six", "300055866"],
    ["M like Mike, D as in Delta, 9914", "MD9914"],
    ["[REDACTED] 4567 [laugh] 8", "45678"],
    // "TE" is two letters. Only "te" is the name of one.
    ["Seven TE, four four, one six, M three", "7TE4416M3"],
    ["siete, te, e, cuatro cuatro, uno seis", "7TE4416"],
    ["5WB for Bristol, 2203, K7", "5WB2203K7"],
    ["Cinco, uve doble de Washington, be de Barcelona, dos dos, cero tres", "5WB2203"],
    ["Five, X for X-ray, two two zero three", "5X2203"],
    ["Five X for X ray, two two zero three", "5X2203"],
    ["5WV for Bravo, 2203K7", "2203K7", "5WB2203K7"],
    ["MN for Mike 4408", "4408", "MM4408"],
    ["El DNI de Marta, 12345678", "12345678", "DNM12345678"],
    [
      "Pedido 4567, DNI de Marta 12345678",
      "4567DNID",
      "4567DNI",
      "4567",
      "12345678",
      "4567DNM12345678",
    ],
    ["The PIN for Nora: 4567", "PIN4567", "4567"],
    ["OK. For Marta, 4567", "4567"],
    ["300055866's your order number. MM 4408", "300055866", "MM4408", "4408"],
    ["So the full one's three zero zero zero, five five, eight six six", "300055866"],
    ["El 22 de enero a las 9:15, 386,20 €."],
  ] as const)
    expect(writtenCodes(said)).toEqual([...written]);
});

test("a code that is said again beside itself is one code", () => {
  for (const [said, ...written] of [
    ["La referencia es QF-3085 —cu de queso, efe de Francia—.", "QF3085", "3085"],
    ["QF-3085, cu de queso y efe de Francia. Gracias", "QF3085", "3085"],
    // The word for the first letter is wrong.
    ["Es cu de Córdoba, efe de Francia: QF-3085, tres, cero, ocho, cinco.", "QF3085", "3085"],
    ["QF-3085: cu de queso, efe de Francia, guion, tres, cero, ocho, cinco.", "QF3085", "3085"],
    ["Q for Quebec, F for Foxtrot, three zero eight five, QF3085, QF-3085", "QF3085", "3085"],
    ["7741-LM, L for Lima, M for Mike", "7741LM", "7741"],
    ["M-300, M for Mike", "M300"],
    ["300055866, three zero zero zero, five five, eight six six", "300055866"],
    ["K-4408, four four zero eight", "K4408"],
    // An ordinary word at either end can look like a letter.
    [
      "Your reference will be QF-3085: Q for Quebec, F for Foxtrot, three zero eight five.",
      "BQF3085",
      "QF3085",
      "3085",
    ],
    ["QF-3085: cu de queso, efe de Francia, tres, cero, ocho, cinco, OK?", "QF3085", "3085"],
    [
      "Order ID 300055866: three zero zero zero, five five, eight six six.",
      "ID300055866",
      "300055866",
    ],
    ["Es de QF-3085, cu de queso, efe de Francia", "DQF3085", "QF3085", "3085"],
    ["Order ID 300055866, OK?", "ID300055866OK", "ID300055866", "300055866OK", "300055866"],
    // What says something new goes on with it.
    ["QF-3085, two", "QF30852", "30852"],
    ["QF-3085, three zero eight six", "QF30853086", "30853086"],
    ["W for Whiskey, one two three, W for Whiskey", "W123W"],
    ["K-4408, K", "K4408K"],
    ["AB-12, 12", "AB1212", "1212"],
    ["4567 4567", "45674567"],
  ] as const)
    expect(writtenCodes(said)).toEqual([...written]);
});

test("a code keeps the hyphens it is written or said with", () => {
  for (const [said, code, written] of [
    ["The serial is SN-55027.", "SN55027", "SN-55027"],
    ["S for Sierra, N for November, dash five five zero, two seven", "SN55027", "SN-55027"],
    ["ese de Sevilla, ene de Navarra, guion cinco cinco cero, dos siete", "SN55027", "SN-55027"],
    ["SN 55027, that is SN-55027.", "SN55027", "SN-55027"],
    ["Ticket 7741-LM", "7741LM", "7741-LM"],
    ["Order 300-055-866", "300055866", "300-055-866"],
    ["SN 55027", "SN55027", "SN55027"],
    // These only keep the figures apart, and the dash stands before the code.
    ["It is 5-5-0-2-7.", "55027", "55027"],
    ["It is 5-5-0-27.", "55027", "55027"],
    ["Dash 4567", "4567", "4567"],
    ["SN - 55027", "SN55027", "SN-55027"],
    ["S-N-5-5-0-2-7", "SN55027", "SN55027"],
    // One of them has it, whichever comes first.
    ["SN55027, SN-55027", "SN55027", "SN-55027"],
    ["SN-55027, SN55027", "SN55027", "SN-55027"],
    ["QF3085: cu, efe, guion, tres cero ocho cinco", "QF3085", "QF-3085"],
    ["QF3085: cu de Córdoba, efe de Francia, guion, tres, cero, ocho, cinco.", "QF3085", "QF-3085"],
    ["300055866, 300-055-866", "300055866", "300-055-866"],
    ["SN300055866: 300-055-866", "SN300055866", "SN300-055-866"],
    ["QF3085, Q for Quebec, F for Foxtrot, dash, 3085, QF3085", "QF3085", "QF-3085"],
  ] as const)
    expect(codesAsWritten(said).get(code)).toBe(written);
});

test("a code said over and over is one code, unless something else follows", () => {
  for (const [said, code] of [
    ["QF-3085", "QF3085"],
    ["3085-QF", "3085QF"],
    ["A1B23", "A1B23"],
    ["K-4408", "K4408"],
    ["300055866", "300055866"],
  ] as const) {
    const again = `${said}, `.repeat(200);
    expect(writtenCodes(again)).toContain(code);
    expect(writtenCodes(`${again}9`)).not.toContain(code);
  }
});

/** How often a part of this many words and repeats is taken out to be looked at. */
function looksAt(said: string, times: number, end: string): number {
  const slice = spyOn(Array.prototype, "slice");
  try {
    // Each of the words could be left out by itself.
    writtenCodes("OK ".repeat(times) + said.repeat(times) + end);
    return slice.mock.calls.length;
  } finally {
    slice.mockRestore();
  }
}

test("twice as many words and repeats are not gone through four times as often", () => {
  for (const said of ["QF-3085, ", "QF3085, "]) {
    expect(writtenCodes("OK ".repeat(200) + said.repeat(200))).toContain("QF3085");
    for (const end of ["", "9"])
      expect(looksAt(said, 100, end)).toBeLessThan(2.5 * looksAt(said, 50, end));
  }
});

test("accepts a code however the listener writes it", () => {
  for (const [said, ...heard] of [
    [
      "tres tres uno, uno nueve cero, cero cuatro",
      "331-190-04.",
      "Doble tres, doble uno, nueve, doble cero, cuatro.",
      "treinta y tres, once, noventa, cero cuatro",
      "dos treses, dos unos, nueve, dos ceros, cuatro",
    ],
    ["Six one two, two five five, five seven seven", "Six twelve, 25, fifty-five, seventy-seven"],
    ["uve doble tres cuatro cinco seis", "W3456", "uve doble tres cuatro cinco seis"],
    ["cuatro cinco seis siete i griega", "4567Y"],
    ["Tres ce ge, cinco uno, siete siete, be cero.", "3CG5177B0", "3 cegé 5177 ve 0"],
    ["OK. Three three one, one nine zero.", "Okay, 331-190."],
    ["Your PIN: four five six seven.", "Your pin, 4567."],
    ["Oh, four five six seven.", "4567."],
    ["We open at nine oh five.", "We open at 9:05."],
    ["Between two hundred and three hundred pounds.", "Between £200 and £300."],
    ["three O four five six", "30456", "3O456", "three oh four five six"],
    ["R O four oh eight", "R0408", "RO408"],
    ["seis doce, treinta, cinco cinco, setenta", "612 30 55 70"],
    ["six twelve, fifty, five five, seventy", "612 50 55 70"],
    ["La habitación doble, cuatro cinco seis siete.", "La habitación doble, 4567."],
    [
      "It's £24.90, and the code is four five six seven.",
      "It's twenty-four ninety. The code is 4567",
    ],
    ["The code is three three one one, for half past two.", "The code is 3311 for 2:30."],
  ])
    for (const text of heard) expect(misread(said!, text)).toEqual([]);
});

test("catches a digit dropped, doubled or changed, wherever it is", () => {
  const said = "tres tres uno, uno nueve cero, cero cuatro";
  for (const heard of ["331-190-4", "3311900", "33119003", "333119004", "331190044", ""])
    expect(misread(said, heard)).toEqual([{ signs: "33119004", said }]);
  expect(misread(`${said}. Repito, ${said}.`, "3311904. Repito, 33119004.")).toHaveLength(1);
  // The letters came out as one more digit.
  expect(misread("RES, cuatro cero ocho ocho", "Tres 4088")).toHaveLength(1);
});

test("hears whether a letter with a word came out, and leaves bare letters alone", () => {
  const said = "Five W, B for Bravo, two two, zero three, D for Delta";
  for (const heard of [
    "5WB2203D.",
    "5 W, V for Bravo, 2203, T for Delta.",
    "5W Bravo 2203 Delta.",
    "5 V, B for Bravo, 2203, D for Delta.",
  ])
    expect(misread(said, heard)).toEqual([]);
  for (const heard of ["5W 2203, D for Delta.", "5WV2203D.", "5WB2203.", "5WB203D."])
    expect(misread(said, heard)).toEqual([{ signs: "5B2203D", said }]);
  // Every digit of it is checked, also one that stands between two letters.
  expect(misread("Three, C for Charlie, five one, B for Bravo, zero", "3C51B.")).toHaveLength(1);
  expect(misread("Uve de Valencia, be de Barcelona, tres uno cero", "VB310")).toEqual([]);
  expect(misread("Ge de Granada, ce de Cáceres, nueve cero dos", "Granada Cáceres 902")).toEqual(
    [],
  );
  expect(misread("B for Bristol, D for Dog, four five six", "Bristol, Dog, 456")).toEqual([]);
  expect(misread("Uve de Valencia, be de Barcelona, tres uno cero", "V310")).toHaveLength(1);
  expect(codes("I'm calling for Kate, D for Delta. Two of us.")).toEqual([]);
});

test("does not take a right code for a slip", () => {
  for (const [said, ...heard] of [
    [
      "Quedamos a las nueve. Be de Barcelona, siete siete uno nueve.",
      "A las 9:00. B de Barcelona, 7719.",
    ],
    [
      "See you at nine. N for November, four five six seven.",
      "See you at 9:00. N for November, 4567.",
    ],
    [
      "See you at nine PM. B for Bravo, four five six seven.",
      "See you at 9:00 PM. B for Bravo, 4567.",
    ],
    ["Son veinte. Be de Barcelona, siete siete uno nueve.", "Son 20,00 €. B de Barcelona, 7719."],
    ["Seven, O for Oscar, B for Bravo, four five six", "70B456", "7OB456", "7, O for Oscar, B456"],
    ["O de Oviedo, be de Barcelona, cuatro cinco seis", "0B456", "OB456"],
    ["C for Carl, four five six seven", "C for Karl, 4567", "C4567"],
    ["K for Cate, four five six seven", "K for Kate, 4567", "K4567"],
    ["Five W, B for Bravo, two two, zero three", "5wb2203", "5WB2203"],
    ["Five, X for X-ray, two two zero three", "5X2203", "5, X for Xray, 2203", "5 x ray 2203"],
  ])
    for (const text of heard) expect(misread(said!, text)).toEqual([]);
  for (const [said, ...heard] of [
    ["B for Bravo, M for Mike, 408", "B for Bravo, M for Mike, 488"],
    ["El código es cuatro cinco seis cero, o eso creo.", "El código es 456, o eso creo."],
    ["B for Bravo, B for Bravo, four five six seven", "B for Bravo, 4567", "B4567"],
    ["5WB for Bristol, 2203", "5WV2203", "5W2203"],
    ["Three five... B for Bravo, seven seven one nine", "3B7719"],
    ["M for Mike. T for Tango. Nine nine one four.", "T9914"],
    ["Seven, O for Oscar, B for Bravo, four five six", "7B456"],
  ])
    for (const text of heard) expect(misread(said!, text)).toHaveLength(1);
});

test("takes another spelling of a letter's word for the same word", () => {
  const kate = "J for Juliet, W for Whiskey, A for Alpha, K for Kilo.";
  const marta = "Equis de Xilófono, ka de Kilo, be de Barcelona.";
  expect(misread(kate, "Juliett, Whisky, Alfa, Kilo.")).toEqual([]);
  expect(misread(marta, "Silófono, Quilo, Barcelona.")).toEqual([]);
  expect(misread(kate, "Juliett, Whisky, Bravo, Kilo.")).toHaveLength(1);
});

test("hears a booking reference with few digits or none", () => {
  const kate = "It's H, B for Bravo, N for November, V for Victor, D for Delta, T for Tango.";
  const marta = "Equis siete, ka, pe de París, te de Toledo, eme de Madrid.";
  expect(codes(kate)).toEqual(["BNVDT"]);
  expect(codes(marta)).toEqual(["7PTM"]);
  for (const heard of [kate, "It's HBNVDT.", "It's H, Bravo, November, Victor, Delta, Tango."])
    expect(misread(kate, heard)).toEqual([]);
  for (const heard of [
    "It's H, B for Bravo, N for November, D for Delta, T for Tango.",
    "It's H, B for Bravo, N for November, V for Victor, D for Delta, D for Delta.",
  ])
    expect(misread(kate, heard)).toHaveLength(1);
  expect(misread(marta, "X8KPTM")).toHaveLength(1);
  for (const ordinary of [
    "A for Anna and B for Ben. Two of them. ACME and NATO too.",
    "I like Madrid and I like Paris and I like Rome.",
    "Ese de Madrid, ese de Toledo y ese de Sevilla.",
  ])
    expect(codes(ordinary)).toEqual([]);
});

const yes = () => true;
let isCode = true;
const hear = async (allowed: () => boolean, ...answers: string[]) => {
  const models: unknown[] = [];
  const ear = createCodeEar({
    apiKey: "test-key",
    isCode: async () => isCode,
    fetch: async (_url, { body }) => {
      models.push((body as FormData).get("model"));
      return Response.json({ text: answers[models.length - 1] });
    },
  });
  const slip = await ear({
    pcm: new Uint8Array(48),
    said: "Es cero cero siete, cuatro cinco dos, uno ocho.",
    language: "es-ES",
    allowed,
  });
  return { asked: models.length, slip };
};

test("needs two recognisers to miss a digit before it calls it a slip", async () => {
  expect(await hear(yes, "007 452 18")).toEqual({ asked: 1, slip: undefined });
  expect(await hear(yes, "0074518", "00745218")).toEqual({ asked: 2, slip: undefined });
  expect(await hear(yes, "0074518", "007 45 18")).toEqual({
    asked: 2,
    slip: {
      code: "00745218",
      said: "cero cero siete, cuatro cinco dos, uno ocho",
      heard: "007 45 18",
    },
  });
  // Two hearings differ, but it was no code: "nine oh five" and "9:05".
  isCode = false;
  expect(await hear(yes, "0074518", "007 45 18")).toEqual({ asked: 2, slip: undefined });
  isCode = true;
  // The call is locked while the first one listens.
  let asked = 0;
  expect(await hear(() => (asked += 1) === 1, "0074518")).toEqual({ asked: 1, slip: undefined });
});

async function call(codeEar: CodeEar, isPhoneAuthLocked = () => false) {
  const socket = new FakeSocket();
  const gateway = new OpenAiLiveGateway({
    apiKey: "test-key",
    codeEar,
    isPhoneAuthLocked,
    timing: {
      codeEarQuietMs: 5,
      codeSlipWaitMs: 1_000,
      callEndNoSpeechMs: 100,
      callEndPlayoutBufferMs: 0,
      phoneReplyWindowMs: 0,
    },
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
    sessionChannel: "phone_call",
    sdp: "v=0\r\n",
    persona: { effectiveLiveInstructions: "Be concise.", voice: "marin", assistantName: "Kate" },
  });
  await Bun.sleep(5);
  let clock = 0;
  // Three seconds of audio, silent in the last one.
  const says = (text: string, { missing = -1, pauses = true, early = 0 } = {}) => {
    for (let at = 0; at < 3_000; at += 1_000)
      if (at !== missing)
        socket.emit({
          type: "session.output_audio.delta",
          delta: Buffer.alloc(48 * 1_000, pauses && at === 2_000 ? 0 : 9).toString("base64"),
          start_ms: clock + at,
          end_ms: clock + at + 1_000,
        });
    socket.emit({
      type: "session.output_transcript.delta",
      event_id: crypto.randomUUID(),
      delta: text,
      start_ms: clock + 1_000 - early,
      end_ms: clock + 2_000,
    });
    clock += 3_000;
  };
  const corrections = () =>
    socket.sent.filter(({ type }) => type === "session.commentary.append").map((e) => e.content);
  return { gateway, socket, says, corrections };
}

const SLIP = {
  code: "33119004",
  said: "three three one, one nine zero, zero four",
  heard: "331 190 4",
};

test("has her put a misread code right with what was heard, twice at most", async () => {
  const clips: number[] = [];
  const line = await call(async ({ pcm }) => {
    clips.push(pcm.length / 48);
    return SLIP;
  });
  for (const times of [1, 2, 2]) {
    line.says("It's three three one, one nine zero, zero four.");
    await Bun.sleep(30);
    expect(line.corrections()).toHaveLength(times);
  }
  expect(clips[0]).toBe(3_000);
  expect(line.corrections()[0]).toContain(`"${SLIP.heard}"`);
  expect(line.corrections()[0]).toContain(`"${SLIP.said}"`);
  line.gateway.closeAll();
});

test("listens to a code whole, however late its words come", async () => {
  const heard: [string, number][] = [];
  const line = await call(async ({ said, pcm }) => {
    heard.push([said, pcm.length / 48]);
    return undefined;
  });
  line.says("Okay. ");
  await Bun.sleep(30);
  // No new word for a while, but she is still speaking.
  line.says("Seven ", { pauses: false, early: 1_200 });
  await Bun.sleep(30);
  line.says("three three, five two two, zero zero.");
  await Bun.sleep(150);
  expect(heard).toEqual([["Seven three three, five two two, zero zero.", 7_000]]);
  line.gateway.closeAll();
});

test("does not judge a code when part of the audio is missing", async () => {
  let listened = 0;
  const line = await call(async () => {
    listened += 1;
    return undefined;
  });
  line.says("Three three one, one nine zero, zero four.", { missing: 1_000 });
  await Bun.sleep(30);
  expect(listened).toBe(0);
  line.gateway.closeAll();
});

test("does not hang up on a code that may need putting right", async () => {
  const { promise, resolve } = Promise.withResolvers<typeof SLIP>();
  const line = await call(() => promise);
  line.says("Three three one, one nine zero, zero four.");
  await Bun.sleep(10);
  line.says("Goodbye!");
  await Bun.sleep(10);
  let done = false;
  const finished = line.gateway
    .finishPhoneSpeech({ voiceSessionId: "codes", providerSessionId: "live_codes" })
    .then(() => (done = true));
  await Bun.sleep(200);
  expect(done).toBe(false);
  resolve(SLIP);
  await Bun.sleep(50);
  expect(line.corrections()).toHaveLength(1);
  await finished;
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

test("reports what each recogniser cost, by the length of the clip", async () => {
  const paid: [string, number | undefined][] = [];
  const ear = createCodeEar({
    apiKey: "test",
    isCode: async () => true,
    onUsage: ({ model, reportedCostUsd }) => void paid.push([model, reportedCostUsd]),
    fetch: async () => Response.json({ text: "three three one, one nine zero, four" }),
  });
  const minute = new Uint8Array(24_000 * 2 * 60);
  const said = "three three one, one nine zero, zero four";
  await ear({ pcm: minute, said, language: "en", allowed: () => true });
  expect(paid).toEqual([
    ["gpt-transcribe", 0.0045],
    ["gpt-4o-transcribe", 0.006],
  ]);
});
