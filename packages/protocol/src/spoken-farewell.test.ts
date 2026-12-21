import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { isSpokenHangupRequest, SpokenFarewell } from "./spoken-farewell.ts";

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

function confirm(call: SpokenFarewell, words: string) {
  call.completeTurn();
  call.hear("user", words);
  jest.advanceTimersByTime(2000);
}

test.each([
  "Bye.",
  "Okay, thanks Kate. That’s it for now.",
  "Talk to you later!",
  "I’ll let you know. Thanks, Kate. I’ll speak to you soon.",
  "See ya.",
  "See you.",
  "Thanks, goodbye.",
  "No, that’s it for now.",
  "Nope, bye.",
  "[chuckle ]That’s it for now. Yeah, thanks.",
  "No, thanks. [laugh] that’s that’s it for now. Yeah, thanks.",
  "Thank you for your help. That is it for now.",
  "Yeah. All right, thanks babe See you later",
  "[laugh] Uh, it’s a quick one. Uh, thanks. Thanks again. C- uh, goodbye.",
])("keeps the call up through goodbye playout after %s", (closing) => {
  let ended = 0;
  let playing = true;
  const call = new SpokenFarewell(
    () => ended++,
    () => playing,
  );
  for (const ch of closing) call.hear("user", ch);
  expect(call.pending).toBe(true);
  jest.advanceTimersByTime(6000);
  expect(ended).toBe(0);
  call.hear("assistant", "Bye,");
  call.hear("user", ".");
  jest.advanceTimersByTime(1250);
  call.hear("assistant", " Bex!");
  jest.advanceTimersByTime(2000);
  expect(ended).toBe(0);
  call.completeTurn();
  call.hear("user", "Yeah, bye.");
  jest.advanceTimersByTime(2000);
  expect(ended).toBe(0);
  playing = false;
  jest.advanceTimersByTime(500);
  expect(ended).toBe(1);
  call.hear("user", "Bye");
  call.hear("assistant", "Bye!");
  jest.advanceTimersByTime(6000);
  expect(ended).toBe(1);
});

test.each([
  "How do I say goodbye?",
  "Send Jo a text saying talk to you later.",
  "Don’t hang up when I say bye.",
  "Bye for now is the song title.",
  "That's it for now on the release. What’s next?",
  "Write this down. Thanks. Bye.",
  "Tell Jo that I’ll speak to you soon. Thanks, Kate. See ya.",
  "Thanks!",
  "See you at the cafe.",
  "See you. Wait, one more thing.",
  "No, don’t say bye yet.",
  "That’s it for now?",
  "Hang up the picture.",
  "Can you hang up on Jo?",
  "That's it, thank you.",
])("keeps an ordinary conversation open: %s", (text) => {
  const call = new SpokenFarewell(() => {
    throw new Error("unexpected hangup");
  });
  call.hear("user", text);
  call.hear("assistant", "You can say goodbye.");
  jest.advanceTimersByTime(6000);
  expect(call.pending).toBe(false);
});

test("a trailing incomplete Live sound cue does not swallow a reciprocal goodbye", () => {
  let ended = 0;
  const call = new SpokenFarewell(() => ended++);
  call.hear("user", "Thanks. Kate. See you. [chuckle");
  call.hear("assistant", "Bye, Bex.");
  jest.advanceTimersByTime(2000);
  expect(ended).toBe(0);
  confirm(call, "Bye.");
  expect(ended).toBe(1);
});

test("new speech, interruption or teardown disarms a pending goodbye", () => {
  for (const cancel of ["speech", "no", "reset", "close"]) {
    const call = new SpokenFarewell(() => {
      throw new Error("unexpected hangup");
    });
    call.hear("user", "Bye");
    call.hear("assistant", "Goodbye!");
    if (cancel === "speech") call.hear("user", "Wait, one more thing");
    else if (cancel === "no") call.hear("user", " No!");
    else if (cancel === "reset") call.reset();
    else call.close();
    jest.advanceTimersByTime(6000);
    expect(call.pending).toBe(false);
  }
});

test("a late caller fragment can finish a signoff after Kate starts or finishes answering", () => {
  for (const [first, last] of [
    ["Thanks, Kate. That's it for now. Talk to you", " later"],
    ["Talk to you", " later"],
  ]) {
    let ended = 0;
    const call = new SpokenFarewell(() => ended++);
    call.hear("user", first!);
    jest.advanceTimersByTime(200);
    call.hear("assistant", "You got it. Bye, Joe.");
    jest.advanceTimersByTime(100);
    call.hear("user", last!);
    jest.advanceTimersByTime(2500);
    expect(ended).toBe(0);
    confirm(call, "Bye.");
    expect(ended).toBe(1);
  }
});

test.each(["released turn", "audio timestamps"])(
  "a quick goodbye starts a new turn using %s",
  (boundary) => {
    let ended = 0;
    const call = new SpokenFarewell(() => ended++);
    call.hear("user", "What time is it?");
    call.hear("assistant", "It's noon.", boundary === "audio timestamps" ? 550 : undefined);
    if (boundary === "released turn") call.completeTurn();
    jest.advanceTimersByTime(850);
    call.hear("user", "Bye", boundary === "audio timestamps" ? 850 : undefined);
    call.hear("user", ".");
    call.hear("assistant", "Goodbye!");
    jest.advanceTimersByTime(2000);
    expect(ended).toBe(0);
    confirm(call, "Bye.");
    expect(ended).toBe(1);
  },
);

test.each([
  [" See ya.", "", 1],
  [" See ya. Wait, which pair was cheaper?", "", 0],
  [" See ya.", "Wait, which pair did you want?", 0],
] as const)(
  "late closing words after a reciprocal goodbye: %s / %s",
  (lastTurn, reply, expected) => {
    let ended = 0;
    let playing = true;
    const call = new SpokenFarewell(
      () => ended++,
      () => playing,
    );
    call.hear("user", "I'll let you know.");
    call.hear("user", " Thanks, Kate.");
    call.hear("user", " I'll speak to you soon.", 1500);
    jest.advanceTimersByTime(1300);
    call.hear("assistant", "Don't keep me waiting. Bye-bye.", 3300);
    jest.advanceTimersByTime(600);
    call.hear("user", " Bye.", 2800);
    jest.advanceTimersByTime(1800);
    for (const part of lastTurn.split(/(?= )/u)) call.hear("user", part, 5000);
    if (reply) call.hear("assistant", reply);
    jest.advanceTimersByTime(2500);
    expect(ended).toBe(0);
    playing = false;
    jest.advanceTimersByTime(1000);
    expect(ended).toBe(expected);
  },
);

test("a late fragment spoken before the reply stays with the original caller turn", () => {
  const call = new SpokenFarewell(() => {
    throw new Error("unexpected hangup");
  });
  call.hear("user", "What should I write?");
  call.hear("assistant", "Mm.", 750);
  call.hear("user", " Goodbye.", 600);
  call.hear("assistant", "You can say goodbye.");
  jest.advanceTimersByTime(2000);
  expect(call.pending).toBeFalse();
});

test("a goodbye arriving during Gemini settling waits for the next turn's reply", () => {
  let ended = 0;
  const call = new SpokenFarewell(() => ended++);
  call.hear("user", "What time is it?");
  call.hear("assistant", "It's noon.");
  call.completeOutput();
  jest.advanceTimersByTime(100);
  call.hear("user", "Bye.");
  expect(call.pending).toBeTrue();
  call.hear("assistant", " Bye."); // Late output from the preceding turn.
  jest.advanceTimersByTime(400);
  call.completeTurn();
  jest.advanceTimersByTime(2000);
  expect(ended).toBe(0);
  call.hear("assistant", "Goodbye!");
  jest.advanceTimersByTime(2000);
  expect(ended).toBe(0);
  confirm(call, "Bye.");
  expect(ended).toBe(1);
});

test("Gemini output completion preserves late fragments of a signoff or a quotation", () => {
  for (const [first, last, expected] of [
    ["Talk to you", " later.", 1],
    ["What should I write?", " Goodbye.", 0],
  ] as const) {
    let ended = 0;
    const call = new SpokenFarewell(() => ended++);
    call.hear("user", first);
    call.hear("assistant", "Bye.");
    call.completeOutput();
    call.hear("user", last);
    call.completeTurn();
    jest.advanceTimersByTime(2000);
    expect(ended).toBe(0);
    confirm(call, "Bye.");
    expect(ended).toBe(expected);
  }
});

test("a punctuated courtesy and its late signoff retain the reciprocal goodbye", () => {
  let ended = 0;
  const call = new SpokenFarewell(() => ended++);
  call.hear("user", "Thanks.");
  call.hear("assistant", "Goodbye!");
  call.completeOutput();
  for (const fragment of [" B", "ye", "."]) call.hear("user", fragment);
  call.completeTurn();
  jest.advanceTimersByTime(2000);
  expect(ended).toBe(0);
  confirm(call, "Bye.");
  expect(ended).toBe(1);
});

test.each([
  ["caller", "audio", "reply"],
  ["caller", "reply", "audio"],
  ["audio", "caller", "reply"],
  ["audio", "reply", "caller"],
  ["reply", "caller", "audio"],
  ["reply", "audio", "caller"],
])("Gemini can reciprocate before local release with %s → %s → %s", (...order) => {
  for (const [question, answer, closing] of [
    ["What time is it?", "It's noon.", "Bye."],
    ["Play my playlist.", "Anything else?", "No, thanks."],
  ] as const) {
    let ended = 0;
    const call = new SpokenFarewell(() => ended++);
    call.hear("user", question);
    call.hear("assistant", answer);
    call.completeOutput();
    for (const event of order) {
      if (event === "caller") call.hear("user", closing);
      if (event === "audio") call.resumeOutput();
      if (event === "reply") call.hear("assistant", "Goodbye!");
    }
    call.completeTurn();
    jest.advanceTimersByTime(2000);
    expect(ended).toBe(0);
    confirm(call, "Bye.");
    expect(ended).toBe(1);
  }
});

test("a backchannel cannot turn a quoted goodbye into a caller signoff", () => {
  const call = new SpokenFarewell(() => {
    throw new Error("unexpected hangup");
  });
  call.hear("user", "How should I say");
  call.hear("assistant", "Mm.");
  call.hear("user", " goodbye");
  call.hear("assistant", "You could say bye.");
  jest.advanceTimersByTime(3000);
  expect(call.pending).toBe(false);
});

test.each([
  ["Anything else before we hang up?", "No, thanks.", 1],
  ["Anything else?", "No, I’m good.", 1],
  ["Anything else?", "Nothing else.", 1],
  ["Anything else?", "That’s all.", 1],
  ["Tidal will open once we hang up. Uh. Anything else?", "That's it, thank you", 1],
  ["Anything else?", "That's it. Thank you.", 1],
  ["Anything else?", "No, I don't need anything else, thanks.", 1],
  ["Anything else?", "I don't need anything else for the playlist. Open Maps.", 0],
  ["Want me to try again, or should I walk you through it?", "That's it. Thank you.", 1],
  ["Anything else?", "That's all for music. Put on maps.", 0],
  ["Need anything else?", "No. Actually, wait.", 0],
  ["Would you prefer the live version?", "No.", 0],
])("distinguishes a closing reply from an answer about the task: %s", (offer, reply, count) => {
  let ended = 0;
  const call = new SpokenFarewell(() => ended++);
  call.hear("user", "Play my playlist.");
  call.hear("assistant", String(offer));
  jest.advanceTimersByTime(2000);
  call.hear("user", String(reply));
  call.hear("assistant", "Goodbye!");
  jest.advanceTimersByTime(2000);
  expect(ended).toBe(0);
  confirm(call, "Bye.");
  expect(ended).toBe(count);
});

test("a punctuation delta after the offer leaves the next caller turn separate", () => {
  let ended = 0;
  const call = new SpokenFarewell(() => ended++);
  call.hear("user", "Play my playlist.");
  call.hear("assistant", "Anything else?");
  jest.advanceTimersByTime(3000);
  call.hear("user", " ");
  jest.advanceTimersByTime(50);
  call.hear("user", "No, thanks.");
  call.hear("assistant", "Goodbye!");
  jest.advanceTimersByTime(2000);
  expect(ended).toBe(0);
  confirm(call, "Bye.");
  expect(ended).toBe(1);
});

test("an explicit hangup works in silence and can still be interrupted", () => {
  for (const continued of [false, true]) {
    let ended = 0;
    const call = new SpokenFarewell(() => ended++);
    call.hear("user", "Okay, hang up");
    jest.advanceTimersByTime(700);
    if (continued) call.hear("user", " the picture in the hallway.");
    jest.advanceTimersByTime(2000);
    expect(ended).toBe(continued ? 0 : 1);
  }
});

test.each([
  "Adiós.",
  "adiós",
  "Hasta luego.",
  "Hasta pronto!",
  "Hasta mañana.",
  "hasta manana",
  "Nos vemos.",
  "Nos vemos pronto.",
  "Hablamos luego.",
  "Chao",
  "Chau!",
  "Me tengo que ir.",
  "Me voy ya.",
  "Eso es todo por ahora.",
  "Eso sería todo por ahora.",
  "Ya está por ahora.",
  "Venga, adiós.",
  "Venga hasta luego.",
  "Venga, chao.",
  "Venga, buenas noches.",
  "Vale, gracias Marta. Adiós.",
  "Muchas gracias por tu ayuda. Hasta luego.",
  "Ok, cariño, hasta pronto.",
  "[risa] Venga, gracias. Chao.",
  "Sí, vale, adiós.",
  "Adiós, Marta.",
])("es-ES keeps the call up through goodbye playout after %s", (closing) => {
  let ended = 0;
  let playing = true;
  const call = new SpokenFarewell(
    () => ended++,
    () => playing,
    { locale: "es-ES", assistantName: "Marta" },
  );
  for (const ch of closing) call.hear("user", ch);
  expect(call.pending).toBe(true);
  jest.advanceTimersByTime(6000);
  expect(ended).toBe(0);
  call.hear("assistant", "Adiós,");
  call.hear("user", ".");
  jest.advanceTimersByTime(1250);
  call.hear("assistant", " Bex!");
  jest.advanceTimersByTime(2000);
  expect(ended).toBe(0);
  call.completeTurn();
  call.hear("user", "Sí, adiós.");
  jest.advanceTimersByTime(2000);
  expect(ended).toBe(0);
  playing = false;
  jest.advanceTimersByTime(500);
  expect(ended).toBe(1);
  call.hear("user", "Adiós");
  call.hear("assistant", "¡Adiós!");
  jest.advanceTimersByTime(6000);
  expect(ended).toBe(1);
});

test("es-ES bare buenas noches is an evening greeting, not a signoff", () => {
  let ended = 0;
  const call = new SpokenFarewell(
    () => ended++,
    () => false,
    { locale: "es-ES", assistantName: "Marta" },
  );
  call.hear("user", "Buenas noches, Marta.");
  expect(call.pending).toBe(false);
  call.hear("assistant", "¡Buenas noches, Bex! Qué alegría oírte.");
  jest.advanceTimersByTime(6000);
  expect(call.pending).toBe(false);
  expect(ended).toBe(0);
});

test.each([
  ["Venga, buenas noches.", "Que descanses."],
  ["Buenas noches, hasta mañana.", "Hasta mañana."],
])("es-ES ends after a real buenas noches signoff: %s", (closing, reply) => {
  let ended = 0;
  const call = new SpokenFarewell(
    () => ended++,
    () => false,
    { locale: "es-ES", assistantName: "Marta" },
  );
  call.hear("user", closing);
  expect(call.pending).toBe(true);
  call.hear("assistant", reply);
  jest.advanceTimersByTime(6000);
  expect(ended).toBe(0);
  confirm(call, "Adiós.");
  expect(ended).toBe(1);
});

test.each([
  "¿Cómo se dice adiós?",
  "¿Cómo se dice adios?",
  "Mándale un mensaje a Dani diciendo hasta luego.",
  "No cuelgues cuando diga adiós.",
  "Cuelga el cuadro en el salón.",
  "Nos vemos en el café.",
  "Hasta luego es una canción.",
  "Eso es todo por ahora?",
  "Hablas con Marta del proyecto.",
  "Gracias.",
  "No, espera un momento.",
  "¿Puedes colgar el cuadro?",
  "Escribe esto. Gracias. Adiós.",
  "Dile a Marta adiós. Gracias. Hasta luego.",
  "«Hasta luego». Gracias. Adiós.",
])("es-ES keeps an ordinary conversation open: %s", (text) => {
  const call = new SpokenFarewell(
    () => {
      throw new Error("unexpected hangup");
    },
    undefined,
    { locale: "es-ES", assistantName: "Marta" },
  );
  call.hear("user", text);
  call.hear("assistant", "Puedes decir adiós.");
  jest.advanceTimersByTime(6000);
  expect(call.pending).toBe(false);
});

test.each([
  "Vale, cuelga.",
  "Cuelga la llamada",
  "¿Puedes colgar?",
  "Puedes colgar la llamada, por favor.",
  "Por favor, termina la llamada.",
  "Marta, corta la llamada.",
  "Podrías terminar esta llamada, Marta.",
  "Oye, puedes colgar la llamada por favor.",
  "Ok, cuelga gracias.",
  "Marta, cuelga.",
])("es-ES recognizes a standalone hangup request: %s", (text) => {
  expect(isSpokenHangupRequest(text, { locale: "es-ES", assistantName: "Marta" })).toBe(true);
});

test.each([
  "Cuelga el cuadro.",
  "No cuelgues cuando diga adiós.",
  "¿Me cuelgas?",
  "Cuelga a Dani.",
  "Puedes colgar el cuadro.",
  "Cuelga la llamada de Dani.",
])("es-ES does not treat conversation as a hangup request: %s", (text) => {
  expect(isSpokenHangupRequest(text, { locale: "es-ES", assistantName: "Marta" })).toBe(false);
});

test("es-ES termina and corta need la llamada or esta llamada to be a hangup request", () => {
  for (const text of [
    "Vale, termina.",
    "Termina, por favor.",
    "¿Puedes terminar?",
    "Marta, corta.",
    "Corta.",
  ])
    expect(isSpokenHangupRequest(text, { locale: "es-ES", assistantName: "Marta" })).toBe(false);
  for (const text of ["Termina esta llamada.", "Corta la llamada, por favor."])
    expect(isSpokenHangupRequest(text, { locale: "es-ES", assistantName: "Marta" })).toBe(true);
});

test("es-ES trailing thanks after an inverted exclamation keeps the signoff", () => {
  let ended = 0;
  const call = new SpokenFarewell(
    () => ended++,
    () => false,
    { locale: "es-ES", assistantName: "Marta" },
  );
  call.hear("user", "Nos vemos mañana. ¡Muchas gracias, Marta! Hasta luego.");
  expect(call.pending).toBe(true);
  call.hear("assistant", "Hasta luego.");
  jest.advanceTimersByTime(6000);
  expect(ended).toBe(0);
  confirm(call, "Adiós.");
  expect(ended).toBe(1);
});

test("assistant names localize hangup requests without hardcoding Kate", () => {
  expect(isSpokenHangupRequest("Marta, hang up", { assistantName: "Marta" })).toBe(true);
  expect(isSpokenHangupRequest("Kate, hang up", { assistantName: "Marta" })).toBe(false);
  expect(isSpokenHangupRequest("Kate, could you please end this call?")).toBe(true);
  expect(isSpokenHangupRequest("Okay, can you hang up now?")).toBe(true);
  expect(isSpokenHangupRequest("All right, can you hang up for me?")).toBe(true);
  expect(isSpokenHangupRequest("Go ahead and hang up, Kate.")).toBe(true);
  expect(isSpokenHangupRequest("You can end the voice call now.")).toBe(true);
  expect(
    isSpokenHangupRequest("Bueno, puedes colgar ya, por favor.", {
      locale: "es-ES",
      assistantName: "Marta",
    }),
  ).toBe(true);
  expect(
    isSpokenHangupRequest("eh, cuelga, pero cuelga mujer", {
      locale: "es-ES",
      assistantName: "Marta",
    }),
  ).toBe(true);
  expect(
    isSpokenHangupRequest("Oye, cierra la llamada ya, porfa.", {
      locale: "es-ES",
      assistantName: "Marta",
    }),
  ).toBe(true);
  expect(
    isSpokenHangupRequest(
      "¿Qué pasa, Dios mío? Tapaba. ¿No tienes la herramienta para colgar la llamada",
      {
        locale: "es-ES",
        assistantName: "Marta",
      },
    ),
  ).toBe(false);
});

test("es-ES explicit hangup works in silence and can still be interrupted", () => {
  for (const continued of [false, true]) {
    let ended = 0;
    const call = new SpokenFarewell(() => ended++, undefined, {
      locale: "es-ES",
      assistantName: "Marta",
    });
    call.hear("user", "Vale, cuelga");
    jest.advanceTimersByTime(700);
    if (continued) call.hear("user", " el cuadro que está en el salón.");
    jest.advanceTimersByTime(2000);
    expect(ended).toBe(continued ? 0 : 1);
  }
});

test.each([
  ["¿Algo más?", "No, gracias.", 1],
  ["¿Necesitas algo más?", "Nada más.", 1],
  ["¿Alguna cosa más?", "Eso es todo.", 1],
  ["¿Algo más?", "Con eso me vale.", 1],
  ["¿Algo más?", "No, espera un momento.", 0],
] as const)("es-ES distinguishes a closing reply after %s: %s", (offer, reply, count) => {
  let ended = 0;
  const call = new SpokenFarewell(() => ended++, undefined, {
    locale: "es-ES",
    assistantName: "Marta",
  });
  call.hear("user", "Pon mi lista.");
  call.hear("assistant", offer);
  jest.advanceTimersByTime(2000);
  call.hear("user", reply);
  call.hear("assistant", "Adiós, Bex.");
  jest.advanceTimersByTime(2000);
  expect(ended).toBe(0);
  confirm(call, "Adiós.");
  expect(ended).toBe(count);
});

test("es-ES new speech, interruption or teardown disarms a pending goodbye", () => {
  for (const cancel of ["speech", "no", "reset", "close"]) {
    const call = new SpokenFarewell(
      () => {
        throw new Error("unexpected hangup");
      },
      undefined,
      { locale: "es-ES", assistantName: "Marta" },
    );
    call.hear("user", "Adiós");
    call.hear("assistant", "¡Hasta luego!");
    if (cancel === "speech") call.hear("user", "Espera, una cosa más");
    else if (cancel === "no") call.hear("user", " No!");
    else if (cancel === "reset") call.reset();
    else call.close();
    jest.advanceTimersByTime(6000);
    expect(call.pending).toBe(false);
  }
});

test("es-ES strips Spanish and English live sound cues", () => {
  for (const text of [
    "[risa] Adiós.",
    "[risas] Hasta luego.",
    "[suspiro] Chao.",
    "[chuckle] Vale, adiós.",
    "Vale, adiós. [risa",
  ]) {
    let ended = 0;
    const call = new SpokenFarewell(() => ended++, undefined, {
      locale: "es-ES",
      assistantName: "Marta",
    });
    call.hear("user", text);
    expect(call.pending).toBe(true);
    call.hear("assistant", "Adiós.");
    jest.advanceTimersByTime(6000);
    expect(ended).toBe(0);
    confirm(call, "Adiós.");
    expect(ended).toBe(1);
  }
});

test("es-ES closes after multi-clause goodbyes with muchísimas gracias and wrap-up courtesies", () => {
  for (const [caller, reply] of [
    [
      "Eso es, eso es. Venga, genial. Muchísimas gracias, Marta Hasta luego. Adiós Chao",
      "Nada. Hasta luego. Chao. Adiós.",
    ],
    ["Nos vemos mañana entonces. Muchísimas gracias, Marta. Hasta luego.", "Un beso, hasta luego."],
    [
      "Sí, me voy a dormir, que estoy muertita. Venga. Besito. Adiós",
      "Claro. [laugh] Venga, un besito. Adiós.",
    ],
  ] as const) {
    let ended = 0;
    const call = new SpokenFarewell(
      () => ended++,
      () => false,
      {
        locale: "es-ES",
        assistantName: "Marta",
      },
    );
    call.hear("user", caller);
    expect(call.pending).toBe(true);
    call.hear("assistant", reply);
    jest.advanceTimersByTime(6000);
    expect(ended).toBe(0);
    confirm(call, "Adiós.");
    expect(ended).toBe(1);
  }
});

test.each([
  ["Night.", "Bye.", "", 0],
  ["Night.", "Did you say goodnight?", "Yes, bye.", 1],
  ["Night.", "Did you say goodnight?", "Yes.", 0],
  ["Night.", "Are you saying goodbye?", "Yep.", 0],
  ["Bye.", "You can take care of that tomorrow.", "Alright darling.", 0],
  ["Bye.", "I see you found the file.", "Alright darling.", 0],
  ["Bye.", "You heading off, Bex?", "Yep.", 1],
  ["Bye.", "Okay, are you leaving?", "Yep.", 1],
  ["Bye.", "Did you say you were leaving?", "Yes.", 0],
  ["Bye.", "Oh, you leaving?", "Yep, talk tomorrow.", 1],
  ["Bye.", "Oh, you leaving?", "Alright darling.", 0],
  ["Bye.", "Oh, you leaving?", "Yeah.", 1],
  ["Bye.", "Are you leaving?", "No, I meant buy.", 0],
  ["Bye.", "Bye, Bex.", "Yep, talk tomorrow.", 1],
  ["Bye.", "Goodbye!", "Alright darling.", 1],
  ["Bye.", "Goodbye!", "Catch you later!", 1],
  ["Bye.", "Goodbye!", "See you tomorrow.", 1],
  ["Bye.", "Goodbye!", "See you tomorrow at noon?", 0],
  ["Bye.", "See you later Bex", "Alright darling.", 1],
  ["Bye.", "Take care Kate", "Alright darling.", 1],
  ["Bye.", "Take Care.", "Alright darling.", 1],
  ["Bye.", "Catch you later Bex.", "Alright darling.", 1],
  ["Bye.", "Take care of it.", "Alright darling.", 0],
  ["Bye.", "See you there.", "Alright darling.", 0],
  ["Bye.", "Goodbye!", "Alright darling, one more thing.", 0],
  ["Bye.", "Goodbye!", "Yep, talk tomorrow about the budget.", 0],
  ["Bye.", "Goodbye!", "No, wait. Talk tomorrow.", 0],
  ["Bye.", "Goodbye!", "Yeah, no.", 0],
  ["Bye.", "It might rain.", "Alright darling.", 0],
  ["He said, goodbye.", "Goodbye.", "Yeah, bye.", 0],
  ["Bye.", "Goodbye!", "", 0],
  ["That's it.", "Bye!", "", 0],
  ["Night.", "You heading off?", "Yeah.", 1],
  ["Night.", "Are you saying goodnight?", "No, I said nine.", 0],
  ["Night.", "Are you saying goodnight?", "Yes, bye.", 1],
  ["Night.", "Were you asking about tonight?", "Yes.", 0],
  ["Bye.", "Night, Bex.", "Yeah, bye.", 1],
  ["Bye.", "Bye!", "Yeah.", 0],
  ["Bye.", "Bye!", "Wait, one more thing. Bye.", 0],
  ["Bye.", "Bye!", "Bye, wait, one more thing.", 0],
] as const)(
  "requires a distinct caller confirmation: %s / %s / %s",
  (first, reply, next, count) => {
    let ended = 0;
    const call = new SpokenFarewell(() => ended++);
    call.hear("user", first, 100);
    call.hear("assistant", reply, 900);
    jest.advanceTimersByTime(6000);
    expect(ended).toBe(0);
    if (next) call.hear("user", next, 7100);
    jest.advanceTimersByTime(3000);
    expect(ended).toBe(count);
  },
);

test("a caller fragment touching the end of a reply stays in the original goodbye", () => {
  let ended = 0;
  const call = new SpokenFarewell(() => ended++);
  call.hear("user", "All right, goodbye", 11000);
  call.hear("assistant", "Bye,", 11400);
  call.hear("user", " Kate", 11400);
  call.hear("assistant", " Bex.", 11800);
  jest.advanceTimersByTime(6000);
  expect(ended).toBe(0);
  call.hear("user", "Yeah. Bye.", 19800);
  jest.advanceTimersByTime(2000);
  expect(ended).toBe(1);
});

test.each([500, 2000])(
  "a fragment at %d ms cannot confirm a goodbye ending at 2000 ms",
  (start) => {
    let ended = 0;
    const call = new SpokenFarewell(() => ended++);
    call.hear("user", "Bye.", 100);
    call.hear("assistant", "Bye!", 2000);
    jest.advanceTimersByTime(2100);
    call.hear("user", " Bye.", start);
    jest.advanceTimersByTime(3000);
    expect(ended).toBe(0);
  },
);

test.each(["Okay, hang up", "Kate, could you please end this call?"])(
  "a command waits for playback without another turn: %s",
  (text) => {
    let ended = 0;
    let playing = true;
    const call = new SpokenFarewell(
      () => ended++,
      () => playing,
    );
    call.hear("user", text);
    call.hear("assistant", "Bye.");
    jest.advanceTimersByTime(5000);
    expect(ended).toBe(0);
    playing = false;
    jest.advanceTimersByTime(600);
    expect(ended).toBe(1);
  },
);

test.each(["speech", "reset", "correction"])(
  "a confirmed farewell can still be interrupted by %s",
  (event) => {
    let ended = 0;
    const call = new SpokenFarewell(() => ended++);
    call.hear("user", "Bye", 10);
    call.hear("assistant", "Bye!", 500);
    call.hear("user", "Yeah, bye", 600);
    jest.advanceTimersByTime(1400);
    if (event === "speech") call.speechStarted();
    else if (event === "reset") call.reset();
    else call.hear("user", " wait, one more thing", 2000);
    jest.advanceTimersByTime(3000);
    expect(ended).toBe(0);
  },
);

test.each([
  ["Marta cuelga", true],
  ["Marta hang up", true],
  ["Marta, hang up", true],
  ["I'm heading to bed, go ahead and drop the call for me.", true],
  ["Night.", false],
  ["Don't hang up.", false],
  ["Hang up the picture.", false],
] as const)(
  "a Gemini hangup hint uses settled caller words and the active name: %s",
  (text, expected) => {
    let ended = 0;
    const call = new SpokenFarewell(() => ended++, undefined, {
      locale: "es-ES",
      assistantName: "Marta",
    });
    call.hear("user", text);
    call.completeTurn(text);
    jest.advanceTimersByTime(2000);
    expect(ended).toBe(Number(expected));
  },
);

test.each([
  ["Oh well, I'm so sleepy. Already tucked in bed. Good night.", "Good night, darling."],
  ["I'm super tired, heading off to sleep now, goodnight!", "Goodbye."],
  ["I'm off to bed. Goodnight, Kate.", "Sleep well. Goodnight."],
  ["I have to go now. Bye.", "Bye!"],
  ["I have to go. Bye bye.", "Bye!"],
  ["I'm leaving. Bye for now.", "Take care."],
  ["I'm heading out. Bye, Kate.", "Take care, okay?"],
  [
    "Well, I'm so sleepy. Already tucked in bed. Good night.",
    "Mm, goodnight, Bex. Sleep well, yeah?",
  ],
] as const)("a clear departure needs only a spoken goodbye: %s", (caller, reply) => {
  let ended = 0;
  let playing = true;
  const call = new SpokenFarewell(
    () => ended++,
    () => playing,
  );
  call.hear("user", caller, 100);
  jest.advanceTimersByTime(3000);
  expect(ended).toBe(0);
  call.hear("assistant", reply, 900);
  jest.advanceTimersByTime(3000);
  expect(ended).toBe(0);
  playing = false;
  jest.advanceTimersByTime(600);
  expect(ended).toBe(1);
});

test.each([
  ["The forecast is rain. Bye.", "Bye."],
  ["The baby is tucked in bed. Good night.", "Good night!"],
  ["I'm not going to bed. Good night.", "Good night!"],
  ["If I were going to bed, good night.", "Good night!"],
  ["She said I'm going to bed. Good night.", "Good night."],
  ["I'm off to bed. Good night.", "Are you heading off?"],
  ["I'm off to bed. Good night.", "Goodnight. Wait, which day?"],
  ["I'm off to bed. Good night. Wait, one more thing.", "Good night."],
  ["Alright darling.", "Bye!"],
  ["Yep, talk tomorrow.", "Bye!"],
] as const)("ambiguous signoff stays open: %s / %s", (caller, reply) => {
  const call = new SpokenFarewell(() => {
    throw new Error("unexpected hangup");
  });
  call.hear("user", caller, 100);
  call.hear("assistant", reply, 900);
  jest.advanceTimersByTime(4000);
});

test.each(["speech", "words"])(
  "abandoning a bedtime goodbye clears the exchange on %s",
  (event) => {
    const call = new SpokenFarewell(() => {
      throw new Error("stale goodbye");
    });
    call.hear("user", "I'm off to bed. Goodnight.", 100);
    call.hear("assistant", "Goodnight, darling.", 900);
    jest.advanceTimersByTime(1300);
    if (event === "speech") call.speechStarted();
    else call.hear("user", "Wait, one more thing.", 1500);
    jest.advanceTimersByTime(3000);
    call.hear("user", "What is nine plus two?", 4500);
    call.hear("assistant", "Eleven.", 6000);
    call.hear("user", "Alright darling.", 7100);
    jest.advanceTimersByTime(3000);
  },
);

test("a listening sound in the middle of the caller's sentence preserves the bedtime context", () => {
  let ended = 0;
  const call = new SpokenFarewell(() => ended++);
  call.hear("user", "Well, I'm so", 11200);
  call.hear("assistant", "Oh.", 11600);
  jest.advanceTimersByTime(600);
  call.hear("user", " sleepy Already tucked in bed—good", 12000);
  call.hear("assistant", "Goodnight", 14400);
  call.hear("user", "night", 14400);
  call.hear("assistant", ", Bex. Sleep soft.", 16200);
  jest.advanceTimersByTime(2000);
  expect(ended).toBe(1);
});

test.each([
  ["Me voy a dormir. Buenas noches.", "Buenas noches, cariño.", "", 1],
  ["Me tengo que ir. Chao.", "Chao.", "", 1],
  ["Me voy ya. Adiós.", "Adiós.", "", 1],
  ["Me voy. Hasta pronto.", "Hasta pronto.", "", 1],
  ["No me voy. Adiós.", "Adiós.", "", 0],
  ["Adiós.", "¿Te vas?", "Sí.", 1],
  ["Adiós.", "¿Te vas, cariño?", "Sí.", 1],
  ["Adiós.", "¿Vale, te vas?", "Sí.", 1],
  ["Adiós.", "¿Has dicho adiós?", "Sí.", 0],
  ["Adiós.", "Adiós.", "Vale, cariño.", 1],
  ["Adiós.", "Adiós.", "Hablamos mañana.", 1],
  ["Adiós.", "Adiós.", "Vale, cariño, espera.", 0],
] as const)("Spanish intent and returned goodbyes: %s / %s / %s", (caller, reply, next, count) => {
  let ended = 0;
  const call = new SpokenFarewell(() => ended++, undefined, { locale: "es-ES" });
  call.hear("user", caller, 10);
  call.hear("assistant", reply, 800);
  if (next) call.hear("user", next, 2000);
  jest.advanceTimersByTime(3000);
  expect(ended).toBe(count);
});

test.each([
  ["I'm off to bed.", "Cozy in there?", "Good night.", 1],
  ["I'm tucked in bed.", "Is the rain keeping you awake?", "No, wait. Good night.", 0],
  ["I'm not going to bed.", "Still awake?", "Good night.", 0],
  ["I'm off to bed.", "Sleepy?", "Wait, can we keep talking?", 0],
] as const)(
  "uses only an immediate departure as context for a separate signoff: %s / %s / %s",
  (first, reply, second, count) => {
    let ended = 0;
    const call = new SpokenFarewell(() => ended++);
    call.hear("user", first, 10);
    call.hear("assistant", reply, 900);
    call.hear("user", second, 1500);
    call.hear("assistant", "Goodnight, darling.", 2500);
    jest.advanceTimersByTime(3000);
    expect(ended).toBe(count);
  },
);

test("resuming the conversation discards earlier departure context", () => {
  const call = new SpokenFarewell(() => {
    throw new Error("stale bedtime");
  });
  call.hear("user", "I'm off to bed.", 10);
  call.hear("assistant", "Sleepy?", 900);
  call.hear("user", "Actually, what makes a rainbow?", 1500);
  call.hear("assistant", "Sunlight and rain.", 2500);
  call.hear("user", "Bye.", 4000);
  call.hear("assistant", "Bye.", 4900);
  jest.advanceTimersByTime(3000);
});

test.each([
  ["Goodnight, darling.", "", 1],
  ["Goodnight, darling. Sleep well, yeah?", "", 1],
  ["Goodnight, darling. Sleep well, yeah?", " Bye.", 1],
  ["Goodnight, darling.", " Sleep well, yeah?", 1],
  ["Goodnight, darling. Sleep well,", " yeah?", 1],
  ["Goodnight, darling. Sleep well, ", "yeah?", 1],
  ["Goodnight, darling.", " Wait, are you still there?", 0],
] as const)(
  "a returned goodbye during bedtime playout replaces the pending close: %s",
  (reply, tail, expected) => {
    let ended = 0;
    const call = new SpokenFarewell(() => ended++);
    call.hear("user", "I'm off to bed. Goodnight.", 100);
    call.hear("assistant", reply, 900);
    jest.advanceTimersByTime(1100);
    call.speechStarted();
    jest.advanceTimersByTime(900);
    expect(ended).toBe(0);
    call.hear("user", "Catch you later.", 2100);
    call.hear("assistant", tail, 2300);
    jest.advanceTimersByTime(2000);
    expect(ended).toBe(expected);
  },
);

test("a fast clarification can start before the transcript of an unexpected bye", () => {
  let ended = 0;
  const call = new SpokenFarewell(() => ended++);
  call.hear("user", "What makes a rainbow?", 14200);
  call.hear("assistant", "Sunlight and rain.", 25600);
  jest.advanceTimersByTime(10600);
  call.hear("assistant", " Oh,", 36000);
  call.hear("user", " Bye", 36000);
  call.hear("assistant", " you leaving?", 36400);
  jest.advanceTimersByTime(6000);
  expect(ended).toBe(0);
  call.hear("user", "Yep.", 45000);
  jest.advanceTimersByTime(2500);
  expect(ended).toBe(1);
});

test.each([
  ["en", "I'm off", "Mm,", " to bed. Goodnight.", "Goodnight."],
  ["en", "Well, I'm so sleepy, already tucked in", "Oh, mm-hm.", " bed. Goodnight.", "Goodnight."],
  ["es-ES", "Me tengo", "Ajá.", " que ir. Adiós.", "Adiós."],
] as const)("a listening cue keeps a %s departure together", (locale, start, cue, rest, reply) => {
  let ended = 0;
  const call = new SpokenFarewell(() => ended++, undefined, { locale });
  call.hear("user", start, 100);
  call.hear("assistant", cue, 900);
  call.hear("user", rest, 1000);
  call.hear("assistant", reply, 1800);
  jest.advanceTimersByTime(2500);
  expect(ended).toBe(1);
});

test.each(["Oh, are you?", "Oh, wait.", "Mm-hm. Anything else?"])(
  "a substantive reply still separates caller turns: %s",
  (reply) => {
    let ended = 0;
    const call = new SpokenFarewell(() => ended++);
    call.hear("user", "I'm tucked in", 100);
    call.hear("assistant", reply, 900);
    call.hear("user", " bed. Goodnight.", 1000);
    call.hear("assistant", "Goodnight.", 1800);
    jest.advanceTimersByTime(2500);
    expect(ended).toBe(0);
  },
);
