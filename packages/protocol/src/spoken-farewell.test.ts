import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { SpokenFarewell } from "./spoken-farewell.ts";

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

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
  "Okay, hang up",
  "Kate, could you please end this call?",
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
