import { expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { conversation } from "./spoken-conversation-fixture.ts";

/**
 * Many calls with their events in a random order, each compared with a small model of the rule in
 * docs/source-labels.md. A seed gives the same calls every time. To run others:
 * `CALL_SEEDS=1000-1999 bun test apps/control/src/call-memory-rule.test.ts`.
 */
const SEEDS = (
  process.env.CALL_SEEDS ??
  // The last three are orders that once failed: a call after one that had a Reset, a provider that
  // hung up before the last words were judged, and a screen request while others still were.
  "1-20,72,138,480"
)
  .split(",")
  .flatMap((range) => {
    const [first, last = first] = range.split("-").map(Number) as [number, number?];
    return Array.from({ length: last! - first + 1 }, (_, index) => first + index);
  });
const EVENTS = 36;
const MORE_WORDS = " and so on".repeat(70);

/** The same numbers for the same seed (mulberry32). */
function randomness(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

const VERDICTS = ["ordinary", "screen", "unsure", "failed"] as const;
type Verdict = (typeof VERDICTS)[number] | "open" | "never";
type Judged = { verdict: Verdict };
type Spoken = { text: string; isOwner: boolean; call: Call; asked?: Judged; isCleared?: true };
/** Something the call got, or may have got, before the turn at `at` was said. */
type Limit = { at: number; cause: "source" | "reset" | Judged };
type Call = { limits: Limit[] };

/** What memory may keep, said as directly as possible. */
class Model {
  readonly turns: Spoken[] = [];
  call: Call = { limits: [] };
  /** The words her next reply answers, if they have to be judged. */
  #asked: Judged | undefined;

  isKept({ call, isOwner, asked }: Spoken, at: number): boolean {
    // A turn about the screen stays out with what she answers to it.
    if (asked && asked.verdict !== "ordinary") return false;
    return !call.limits.some(
      (limit) =>
        limit.at <= at &&
        (limit.cause === "reset" ||
          (!isOwner && (limit.cause === "source" || limit.cause.verdict !== "ordinary"))),
    );
  }

  owner(text: string, asked?: Judged) {
    if (asked) this.limit(asked);
    this.#asked = asked;
    this.turns.push({ text, isOwner: true, call: this.call, asked });
  }

  assistant(text: string) {
    this.turns.push({ text, isOwner: false, call: this.call, asked: this.#asked });
  }

  limit(cause: Limit["cause"]) {
    this.call.limits.push({ at: this.turns.length, cause });
  }

  reset() {
    this.limit("reset");
    for (const turn of this.turns) turn.isCleared = true;
  }

  /** What the owner cleared, and all of a call that had a Reset, once another call asks. */
  isClosed({ call, isCleared }: Spoken): boolean {
    return (
      isCleared === true ||
      (call !== this.call && call.limits.some(({ cause }) => cause === "reset"))
    );
  }

  /** Another connection goes on with the call. It counts what is still open as a limit. */
  takeOver() {
    this.#connect(
      this.call.limits.some(
        ({ cause }) => typeof cause === "string" || cause.verdict !== "ordinary",
      ),
    );
  }

  startCall() {
    this.call = { limits: [] };
    this.#connect(false);
  }

  /** A connection starts with the last turns, and with what they drew on. No recaps here. */
  #connect(isLimited: boolean) {
    this.#asked = undefined;
    const history = this.turns
      .map((turn, at) => ({ ...turn, at }))
      .filter((turn) => !this.isClosed(turn) && (!turn.asked || turn.asked.verdict === "ordinary"));
    let last = history.slice(-12);
    // It never starts with an answer to a question it leaves out. If all of them answer that one,
    // it makes room for it.
    const wasAsked = history.slice(0, -12).some(({ isOwner }) => isOwner);
    if (wasAsked && !last[0]!.isOwner)
      last = last.slice(
        Math.max(
          1,
          last.findIndex(({ isOwner }) => isOwner),
        ),
      );
    if (isLimited || last.some((turn) => !turn.isOwner && !this.isKept(turn, turn.at)))
      this.limit("source");
  }
}

async function run(seed: number) {
  const random = randomness(seed);
  const pick = <T>(from: readonly T[]) => from[Math.floor(random() * from.length)]!;
  using timers = stoppedClock();
  const model = new Model();
  const log: string[] = [];
  const open = new Map<string, Judged & { settle: () => void; settled: Promise<void> }>();
  const saved: string[] = [];
  let count = 0;
  let time = 0;
  const failures: string[] = [];

  const save = () => {
    for (const text of host.remember()) {
      const at = model.turns.findIndex((turn) => turn.text === text);
      if (saved.includes(text)) failures.push(`saved twice: ${text}`);
      if (at < 0 || !model.isKept(model.turns[at]!, at)) failures.push(`leaked: ${text}`);
      saved.push(text);
    }
  };
  const options: Parameters<typeof conversation>[0] = {
    isBriefed: false,
    judgeScreen: async ({ dialogue }) => {
      const judged = open.get(dialogue.at(-1)!.text);
      if (!judged) return "ordinary";
      await judged.settled;
      if (judged.verdict === "failed") throw new Error("No verdict");
      return judged.verdict as "ordinary" | "screen" | "unsure";
    },
    classify: async ({ dialogue }) => {
      const { text } = dialogue.at(-1)!;
      return text.startsWith("Look") ? "visual" : open.has(text) ? "unsure" : "none";
    },
    // The daemon reads the ledger a moment later, whatever else is under way.
    onSpoke: () => queueMicrotask(() => isUp && save()),
  };
  let isUp = true;
  let host = await conversation(options);
  let attempt = { desktopAttemptId: crypto.randomUUID() };
  const call = async (method: "POST" | "DELETE", extra: object = attempt) => {
    const answered = host.call(method, extra);
    // One that starts waits a second for the last words of the one before.
    if (method === "POST") await timers.pass(1_100);
    const response = await timers.through(answered);
    if (!response.ok) throw new Error(await response.text());
  };
  const say = async (role: "input" | "output", text: string) => {
    host.say(role, text, (time += 100));
    await timers.pass(80);
  };
  const decide = async (text: string, verdict: Verdict) => {
    const judged = open.get(text)!;
    judged.verdict = verdict;
    judged.settle();
    await timers.pass(80);
  };
  /** Looks for what a Reset closed in all that a connection was started with. */
  const checkGiven = () => {
    const told = host.created.at(-1)!;
    for (const turn of model.turns)
      if (
        model.isClosed(turn) &&
        new RegExp(`${turn.text.replace(MORE_WORDS, "")}(?!\\d)`, "u").test(told)
      )
        failures.push(`given after a Reset: ${turn.text}`);
  };
  const undecided = () => [...open].filter(([, { verdict }]) => verdict === "open");
  const startCall = async () => {
    attempt = { desktopAttemptId: crypto.randomUUID() };
    model.startCall();
    await call("POST");
    checkGiven();
  };

  /** Some turns are long, so that a stretch also ends where the next one would not fit. */
  const words = (what: string) => `${what} ${++count}${random() < 0.2 ? MORE_WORDS : ""}`;

  /** The call can end or drop while someone is still speaking. */
  const cutShort = () => {
    const role = pick(["input", "output", undefined, undefined, undefined] as const);
    if (!role) return;
    const text = words(role === "input" ? "Last words" : "A last reply");
    log.push(text);
    if (role === "input") model.owner(text);
    else model.assistant(text);
    host.say(role, text, (time += 100));
  };

  const events = {
    async owner() {
      const text = words("Plain words");
      model.owner(text);
      await say("input", text);
    },
    async assistant() {
      const text = words("A reply");
      model.assistant(text);
      await say("output", text);
    },
    async undecided() {
      const text = words("Unclear words");
      const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
      const judged = { verdict: "open" as Verdict, settle, settled };
      open.set(text, judged);
      model.owner(text, judged);
      await say("input", text);
    },
    async verdict() {
      const turn = pick(undecided());
      if (!turn) return;
      const verdict = pick(["ordinary", ...VERDICTS] as const);
      log.push(`${turn[0]}: ${verdict}`);
      await decide(turn[0], verdict);
    },
    async screen() {
      const text = words("Look at this");
      model.owner(text, { verdict: "screen" });
      await say("input", text);
    },
    async background() {
      const sources = pick(["kept-out", "unknown", [{ kind: "calendar" }]] as const);
      log.push(JSON.stringify(sources));
      if (typeof sources === "string") model.limit("source");
      host.gateway.addBackground({ ...host.ids(), brief: "A note", sources });
      await timers.pass(80);
    },
    async reset() {
      model.reset();
      await timers.until(host.reset());
      await timers.pass(80);
    },
    async reconnect() {
      cutShort();
      await call("DELETE", { ...attempt, reason: "media-recovery" });
      model.takeOver();
      await call("POST");
      checkGiven();
    },
    async restart() {
      isUp = false;
      await timers.through(host.stop());
      // Nobody is left to judge them.
      for (const [, judged] of undecided()) judged.verdict = "never";
      host = await conversation({ ...options, goesOn: host });
      isUp = true;
      // The daemon looks for what waits when it starts.
      save();
      model.takeOver();
      await call("POST");
      checkGiven();
    },
    async hangUp() {
      cutShort();
      await call("DELETE");
      await startCall();
    },
    async providerHangsUp() {
      cutShort();
      host.end();
      await timers.pass(20);
      if (random() < 0.5) await events.verdict();
      await call("DELETE");
      await startCall();
    },
  };
  // Each seed leaves some kinds out. With all of them, little is ever left to save.
  const rare = (
    ["screen", "background", "reset", "reconnect", "restart", "hangUp", "providerHangsUp"] as const
  ).filter(() => random() < 0.4);
  const isLively = random() < 0.5;
  const next = (): keyof typeof events => {
    const roll = random();
    if (rare.length && roll < 0.12) return pick(rare);
    if (roll < (isLively ? 0.16 : 0.25)) return "verdict";
    if (roll < 0.35) return "undecided";
    return roll < 0.6 ? "owner" : "assistant";
  };

  try {
    await call("POST");
    for (let step = 0; step < EVENTS && !failures.length; step++) {
      const event = next();
      log.push(event);
      await events[event]();
    }
    await call("DELETE");
    for (const [text] of undecided()) {
      const verdict = pick(VERDICTS);
      log.push(`${text}: ${verdict} after the call`);
      await decide(text, verdict);
    }
    await timers.pass(80);
    model.turns.forEach((turn, at) => {
      // What a Reset cleared is not saved any more, but may have been before.
      if (turn.isCleared || saved.includes(turn.text)) return;
      if (model.isKept(turn, at)) failures.push(`lost: ${turn.text}`);
    });
    return failures.length
      ? [`seed ${seed}: ${failures.join(", ")}`, log.join(" > ")].map((line) =>
          line.replaceAll(MORE_WORDS, ""),
        )
      : [];
  } finally {
    isUp = false;
    for (const { settle } of open.values()) settle();
    await host.close();
  }
}

test("memory keeps what the rule allows, whatever the order of events", async () => {
  const failed: string[] = [];
  for (const seed of SEEDS) failed.push(...(await run(seed)));
  expect(failed).toEqual([]);
}, 600_000);
