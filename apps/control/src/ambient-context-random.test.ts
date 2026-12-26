import { expect, test } from "bun:test";
import {
  AmbientSlots,
  type AmbientItem,
  type AmbientMessage,
  type AmbientSource,
} from "./ambient-context.ts";

/**
 * Random days with two calendars that share events, and a list. A listener takes every message
 * literally. However updates, withdrawals, compactions and new sessions fall, what the listener
 * believes in the end has to be what is true, and no change may be told as news twice in a row.
 */
const sources = ["calendar", "deviceCalendar", "groceries"] as const satisfies AmbientSource[];
const keys = ["a", "b", "c", "d"];
/** An event with a mark, such as that the owner declined, which only one calendar knows. */
const plain = (fact: string) => fact.replace("!", "");
const withPlain = (facts: Iterable<string>) =>
  [...new Set([...facts].flatMap((fact) => [fact, plain(fact)]))].toSorted().join();

function randomDay(seed: number) {
  let state = seed;
  const random = () => (state = (state * 1_664_525 + 1_013_904_223) >>> 0) / 2 ** 32;
  const pick = <T>(choices: readonly T[]) => choices[Math.floor(random() * choices.length)]!;
  let now = 0;
  const log: string[] = [];
  const problems: string[] = [];

  // What is true: when each event takes place, which calendars have it, and what is shared.
  const world = new Map(keys.map((key) => [key, random() < 0.7 ? 1 : 0]));
  const on = new Map(keys.map((key) => [key, pick([[0], [1], [0, 1], [0, 1]])]));
  const marked = new Set(keys.filter(() => random() < 0.3));
  let choice = "all";
  const shared = new Map<AmbientSource, readonly string[]>();
  const actual = (source: (typeof sources)[number]) =>
    [...world].flatMap(([key, time]) => {
      if (!time || (source === "deviceCalendar" && choice === "some" && key < "c")) return [];
      if (source === "groceries") return key > "b" ? [`${key}${time + 4}`] : [];
      const mark = source === "calendar" && marked.has(key) ? "!" : "";
      return on.get(key)!.includes(sources.indexOf(source)) ? [key + time + mark] : [];
    });

  /** Facts and the sources that state them, now and in the instructions, which outlive compaction. */
  let believed = new Map<string, Set<string>>();
  let instructed: typeof believed = new Map();
  const copy = (from: typeof believed) =>
    new Map([...from].map(([fact, by]) => [fact, new Set(by)]));
  const believe = (fact: string, source: string) =>
    (believed.get(fact) ?? believed.set(fact, new Set()).get(fact)!).add(source);
  const isShared = (fact: string) =>
    [...shared.values()].some((facts) => withPlain(facts).includes(fact));
  /** Moves told again as they were told before, whose new time the same message has to take back. */
  const outdated = new Map<string, string>();
  let isToldBefore = false;
  /** The latest change told as news of each event and errand, and what it left of it. */
  const news = new Map<string, { change: string; left: string }>();
  const hearNews = (line: string) => {
    const [fact, before] = line.match(/[a-d]\d!?/gu)!;
    const subject = `${fact![0]}${fact! > `${fact![0]}4`}`;
    const isGone = /^- (?:Cancelled|Done)/u.test(line);
    const left = isGone ? "" : plain(fact!);
    if (!isGone && !before) {
      if (news.get(subject)?.left !== left) news.delete(subject);
      return;
    }
    const change = isGone ? plain(fact!) : `${before} to ${fact}`;
    if (news.get(subject)?.change === change) problems.push(`told twice: ${line}`);
    news.set(subject, { change, left });
  };
  const hear = (source: AmbientSource, line: string) => {
    log.push(`${now} ${source}: ${line}`);
    if (!line.startsWith("- ")) isToldBefore = line.includes("as you were already told");
    if (/This replaces|No longer available|Nothing is left/u.test(line))
      for (const [fact, by] of believed) if (by.delete(source) && !by.size) believed.delete(fact);
    if (!line.startsWith("- ")) return;
    if (!isToldBefore) hearNews(line);
    const [fact, before] = line.match(/[a-d]\d!?/gu)!;
    if (/^- (?:Cancelled|Done)/u.test(line)) {
      for (const other of believed.keys())
        if (plain(other) === plain(fact!)) believed.delete(other);
      if (isShared(plain(fact!))) problems.push(line);
      return;
    }
    if (!shared.get(source)?.includes(fact!)) {
      if (isToldBefore) outdated.set(fact!, line);
      else problems.push(line);
    }
    if (before)
      for (const other of believed.keys())
        if (
          other[0] === fact![0] &&
          other > `${fact![0]}4` === fact! > `${fact![0]}4` &&
          // On the same event, another calendar's mark still holds, and so does what it said of an
          // event that only gained a mark here.
          (plain(other) !== plain(fact!) || (other === before && other !== plain(other)))
        )
          believed.delete(other);
    believe(fact!, source);
  };

  const queue: { message: AmbientMessage; lines: string[] }[] = [];
  const deliver = (count = Infinity) => {
    for (; queue.length && count > 0; count--) {
      const { message, lines } = queue[0]!;
      if (!message.isCurrent()) queue.shift();
      else if (lines.length > 1 && random() < 0.2) {
        hear(message.source, lines.shift()!);
        message.onPartial();
      } else {
        queue.shift();
        for (const line of lines) hear(message.source, line);
        for (const [fact, line] of outdated)
          if (believed.has(fact) && !isShared(fact)) problems.push(line);
        outdated.clear();
        message.onSent();
      }
    }
  };
  /** What the turn check was last told that she knows. */
  let known = "";
  const note = () => (known = JSON.stringify(slots.knowledge()));
  const slots: AmbientSlots = new AmbientSlots({
    locale: "en",
    clock: () => now,
    onDelivered: note,
    send: (message) => void queue.push({ message, lines: message.brief.split("\n") }),
  });

  const read = (source: (typeof sources)[number]) => {
    const facts = actual(source);
    shared.set(source, facts);
    log.push(`${now} read ${source} ${facts.join()}`);
    slots.update({
      source,
      outcome: facts.length ? "fresh" : "empty",
      items: facts.map((text) => ({
        key: text[0]!,
        text,
        fact: plain(text),
      })),
      trust: "untrusted",
      observedAtMs: now,
      scope: source === "deviceCalendar" ? choice : undefined,
    });
  };
  const start = () => {
    const included = new Map<AmbientSource, AmbientItem[]>();
    const listed = new Set<string>();
    for (const { source, items } of slots.states()) {
      const rest = items.filter(({ text }) => !listed.has(text));
      for (const { text } of rest) listed.add(text);
      if (rest.length && random() < 0.8) included.set(source, rest);
    }
    // Something can still change between composing the instructions and starting.
    now++;
    if (random() < 0.4) read(pick(sources));
    believed = new Map();
    for (const [source, items] of included) for (const { text } of items) believe(text, source);
    instructed = copy(believed);
    log.push(`${now} start ${[...believed.keys()].join()}`);
    slots.started(included);
    note();
  };

  slots.hold();
  for (let step = 0; step < 16; step++) {
    now += 1 + Math.floor(random() * 3);
    const action = random();
    if (action < 0.2) {
      const key = pick(keys);
      if (random() < 0.3) marked[marked.has(key) ? "delete" : "add"](key);
      else world.set(key, world.get(key) && random() < 0.4 ? 0 : 1 + Math.floor(random() * 3));
    } else if (action < 0.5) {
      const source = pick(sources);
      if (source === "deviceCalendar" && random() < 0.2) choice = choice === "all" ? "some" : "all";
      read(source);
    } else if (action < 0.6) {
      const source = pick(sources);
      if (shared.delete(source)) log.push(`${now} withdraw ${source}`);
      slots.clear(source);
    } else if (action < 0.68) {
      if (slots.held) continue;
      log.push(`${now} compacted`);
      believed = copy(instructed);
      slots.compacted();
      note();
    } else if (action < 0.76) {
      if (slots.held) start();
      else slots.hold();
    } else deliver(action < 0.9 ? 1 : Infinity);
  }
  if (slots.held) start();
  deliver(random() < 0.5 ? 1 : Infinity);

  // She speaks once more, and every source is looked at again.
  for (const source of shared.keys()) {
    now++;
    read(source as (typeof sources)[number]);
  }
  deliver();
  const truth = withPlain([...shared.values()].flat());
  const heard = withPlain(believed.keys());
  if (heard !== truth) problems.push(`believes ${heard}, but ${truth} is true`);
  if (known !== JSON.stringify(slots.knowledge())) problems.push(`the turn check has ${known}`);
  return problems.length ? [...log, ...problems].join("\n") : undefined;
}

test("what she was told adds up to what is true, however a day unfolds", () => {
  for (let seed = 1; seed <= 5_000; seed++) expect(randomDay(seed)).toBeUndefined();
});
