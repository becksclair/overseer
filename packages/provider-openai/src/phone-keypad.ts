/**
 * Presses the keys of a phone menu while it is still talking.
 *
 * GPT-Live has no tools, and mostly hands a menu over once it has ended. The work that then decides
 * takes seconds, and menus do not wait that long. So on a call that she places, a judge reads what
 * the other end says as it is transcribed, with her errand and the keys that were pressed. Where it
 * is not sure, the menu is left to the work, as it is without this.
 */
import type { MenuKey, PhoneMenuJudge, PhoneMenuVerdict, PointKey } from "./intent.ts";

/**
 * From here on a person or a machine is taken for one. A person is read less often. Not never, since
 * a recording that greets like one can go straight on to its menu.
 */
const LINE_CONFIDENCE = 0.8;
const READ_PERSON_EVERY_MS = 2_000;
/** Words of a sentence come at most this far apart, on calls of the lab. */
export const NO_MORE_WORDS_MS = 1_000;

type Side = "other end" | "assistant";
/** A reading that found a machine: how much of the other end it covers, up to when, and in which turn. */
type Machine = { heardThem: number; saidAt: number; turns: number };
/**
 * `at` is when a key went out, `isOwn` that the reader chose it, and `isRefused` that the menu then
 * turned it down. `machineAt` is what was known before it, which counts again if the phone cannot
 * press it.
 */
type Line = {
  who: Side | "note";
  text: string;
  press?: KeyPress;
  at?: number | undefined;
  isOwn?: boolean;
  isRefused?: boolean;
  machineAt?: Machine | undefined;
};

type Points = {
  all: readonly string[];
  open: readonly string[];
  leads: readonly PointKey[];
  way?: string | undefined;
  taken: readonly PointKey[];
  spent: readonly PointKey[];
};
type Moment = { presses: number; turns: number };
/** As in the handover of a phone call. */
const HANDED_OVER_AS = { "other end": "Caller", assistant: "Assistant", note: "Keypad" } as const;

/** Keys that are about to go to the phone, whoever decided it. */
export type KeyPress = {
  toolCallId: string;
  /** What is really sent. It can be a code, so it is only compared here and never repeated. */
  digits: string;
  /** The keys, if they are the choice from a menu. Without it nothing here repeats them. */
  menuKeys?: string | undefined;
  /** A number that was asked for, such as a code. */
  isNumber?: boolean | undefined;
  /** As a tone in the sound of the call, where the phone would press its own key by itself. */
  isTone?: boolean | undefined;
};

/** The key of a menu, whether it was stated to be one or not. Pauses are no keys. */
function menuKeyOf({ digits, isNumber }: KeyPress): string | undefined {
  const keys = digits.replaceAll(/[wW,]/gu, "");
  return keys.length === 1 && !isNumber ? keys : undefined;
}

export class PhoneMenuReader {
  private readonly lines: Line[] = [];
  /** What each side is still saying. She can talk over a menu, and neither is cut into words by it. */
  private readonly open = new Map<Side, Line>();
  private asking = false;
  /** Something came in while the judge was asked. */
  private isBehind = false;
  private isPerson = false;
  /** How often the other end was heard. */
  heardThem = 0;
  private machineAt: Machine | undefined;
  /** When the other end last began to speak, and up to when what is transcribed was said. */
  private begunAt = -Infinity;
  private saidAt = -Infinity;
  /** Who she was last told is there. */
  private toldOf: "machine" | "person" | undefined;
  private readAt = 0;
  /**
   * How many keys went out, and how many turns the other end has begun. What was decided before the
   * last one can be about a menu that is over, with a person or another menu there by now.
   */
  private presses = 0;
  private turns = 0;
  private isTheirTurn = false;
  /**
   * The key that the last reading found clear. An option can be cut off right before the word that
   * makes it another one, so the key goes out only once the next reading holds to it, or if nothing
   * more is said.
   */
  private likely: { key: MenuKey; isRefused: boolean } | undefined;
  private waiting: ReturnType<typeof setTimeout> | undefined;
  /** What was pressed for the menu that is on, and what it made of that, in order. */
  private tried: (KeyPress | "refused" | "repeat")[] = [];
  private notTaken = 0;
  /** The key that the phone presses for it now, and when that was decided. */
  private own: (Moment & { toolCallId: string; settled: Promise<void> }) | undefined;
  /** Its keys that the work for this call was not told of when it began. */
  private untold: Line[] = [];
  /** The keys that a handover names, until it is known whether it began any work. */
  private readonly named = new Map<string, readonly Line[]>();
  /**
   * What she has to learn or settle, and which of it nobody has answered by the last reading.
   * `leads` has the keys for that by then, `taken` those of the menu before, and `spent` the ones
   * that led to nothing for a point. The judge does not keep track of that in a long call.
   */
  private points: Points | undefined;
  private paused = false;
  private closed = false;
  private readonly end = Promise.withResolvers<void>();

  constructor(
    private readonly options: {
      /** What she rings for, as it stands now. Without it nothing is pressed. */
      errand: () => string | undefined;
      /** The same as single points, once they are known. Until then the errand is read as a whole. */
      points?: (() => readonly string[] | undefined) | undefined;
      /** The language she speaks on this call. */
      language: string;
      judge: PhoneMenuJudge;
      /** Has the phone press it. This asks `pressing` first, as for all others. */
      press: (key: MenuKey, toolCallId: string, isTone: boolean) => Promise<void>;
      onVerdict: (verdict: PhoneMenuVerdict & { latencyMs: number }) => void;
      onPressed: (key: MenuKey) => void;
      /** A machine is there now, or a person after one. `holds` says whether that is still so. */
      onLine: (who: "machine" | "person", holds: () => boolean) => void;
      /** How many tries in a row the menu has not taken, or 0 once that no longer holds. */
      onNotTaken: (tries: number) => void;
      onError: (error: unknown) => void;
    },
  ) {}

  /** Words of either side, as they are transcribed, and when they were said if that is known. */
  heard(who: Side, delta: string, saidAt?: number): void {
    if (this.closed) return;
    // The transcript comes a second or more after the words, so a key can overtake the end of what
    // led to it. Read as what came of the key, that would look like the rest of the menu.
    const key = this.lines.findIndex(({ at }) => at !== undefined && at > (saidAt ?? Date.now()));
    if (who === "other end" && key >= 0) return this.heardBefore(key, delta);

    const isTheirs = who === "other end" && delta.trim() !== "";
    if (isTheirs) {
      this.heardThem += 1;
      this.saidAt = saidAt ?? -Infinity;
    }
    if (isTheirs && !this.isTheirTurn) {
      this.isTheirTurn = true;
      this.turns += 1;
      this.expect(undefined);
    }
    const line = this.open.get(who);
    if (line) line.text += delta;
    else if (delta.trim()) {
      const begun = { who, text: delta.trimStart() };
      this.lines.push(begun);
      this.open.set(who, begun);
    }
    const isDue = !this.isPerson || Date.now() - this.readAt >= READ_PERSON_EVERY_MS;
    if (isTheirs && isDue) void this.read();
  }

  private heardBefore(key: number, delta: string): void {
    const from = this.lines.findLastIndex(({ who }, index) => who === "note" && index < key) + 1;
    const line = this.lines.slice(from, key).findLast(({ who }) => who === "other end");
    if (line) line.text += delta;
    else if (delta.trim()) this.lines.splice(key, 0, { who: "other end", text: delta.trimStart() });
  }

  /** The other end makes itself heard, and what it says is not transcribed yet. */
  began(at: number): void {
    this.begunAt = at;
  }

  /**
   * A machine is at the other end, going by a reading that covers what was heard of it up to `since`,
   * or else all of it. Some recordings never pause, and then there are always words not read yet. The
   * transcript is late, so the last of a recording can come once somebody else has begun to speak.
   */
  isMachine(since = this.heardThem): boolean {
    const { machineAt, turns, begunAt } = this;
    return (
      machineAt !== undefined &&
      machineAt.turns === turns &&
      machineAt.heardThem >= since &&
      machineAt.saidAt >= begunAt
    );
  }

  /** She was told that a machine is on the line, and not yet that a person came on after it. */
  isKnownMachine(): boolean {
    return this.toldOf === "machine";
  }

  /** A side has finished what it said. A person at the other end may have given way to a menu. */
  finished(who: Side): void {
    if (this.closed) return;
    this.open.delete(who);
    if (who === "assistant") return;
    this.isTheirTurn = false;
    if (this.isPerson) void this.read();
  }

  /** Nothing is pressed while the owner takes the call over. If that fails, it goes on. */
  pause(isPaused: boolean): void {
    this.paused = isPaused;
    if (isPaused) this.expect(undefined);
    else if (this.lines.at(-1)?.who !== "note") void this.read();
  }

  /**
   * Until the phone has pressed the key that it presses for the reader, or could not. If the other
   * end has begun something new since that key, or the call is over, the keys that waited were
   * decided for what is gone. Then this returns what came since, and they do not go out.
   */
  async settled({ toolCallId, isNumber }: KeyPress): Promise<readonly string[] | undefined> {
    const { own } = this;
    if (!own || own.toolCallId === toolCallId || isNumber) return;
    const at = this.lines.findIndex((line) => this.isGoingOut(line));
    const from = at < 0 ? this.lines.length : at;
    await Promise.race([own.settled, this.end.promise]);
    if (!this.closed && own.turns === this.turns) return;
    const since = this.lines.slice(from);
    this.untold = this.untold.filter((line) => !since.includes(line));
    return since.map(({ who, text }) => `${HANDED_OVER_AS[who]}: ${text.trim()}`);
  }

  /**
   * Asked right before keys go out. They do not if a key for the same menu went out that whoever
   * asks could not know of. Then this returns what was pressed, and the next time they do.
   */
  pressing(press: KeyPress): readonly string[] | undefined {
    const { toolCallId, menuKeys, isNumber, isTone } = press;
    const isOwn = toolCallId === this.own?.toolCallId;
    if (isOwn && (this.paused || !this.isStill(this.own!))) return [];
    // A tone is the way out where the phone's own keys do not get through, so none of those holds it.
    const holds = this.untold.some((line) => !isTone || line.press?.isTone);
    if (!isOwn && !isNumber) {
      const untold = this.untold.splice(0);
      if (holds) return untold.map((line) => this.told(line));
    }

    const line: Line = {
      who: "note",
      press,
      at: Date.now(),
      isOwn,
      machineAt: this.machineAt,
      text: menuKeys
        ? `The assistant pressed ${menuKeys}${isTone ? ", as a tone in the call" : ""}.`
        : "The assistant entered something on the keypad.",
    };
    this.presses += 1;
    if (menuKeys) this.takeKey(menuKeys);
    // It can lead to a person, who is not heard at once.
    this.machineAt = undefined;
    this.expect(undefined);
    this.tried.push(press);
    this.reportNotTaken();
    this.lines.push(line);
    // What comes after a key is told apart from what led to it.
    this.open.clear();
    if (isOwn) this.untold.push(line);
    return undefined;
  }

  /**
   * After a key that only leads back or on, what the key before it led to had nothing for the points
   * that are still open.
   */
  private takeKey(pressed: string): void {
    if (!this.points) return;
    const { all, open, leads, way, taken, spent } = this.points;
    const found = leads.filter(({ key }) => key === pressed);
    const isWayOn = !found.length && way === pressed;
    this.points = {
      all,
      open,
      leads: [],
      taken: isWayOn ? open.map((point) => ({ point, key: pressed })) : found,
      spent: isWayOn ? [...spent, ...taken.filter(({ point }) => open.includes(point))] : spent,
    };
  }

  /** The phone could not press them. */
  failed({ toolCallId, menuKeys }: KeyPress): void {
    const line = this.lines.findLast(({ press }) => press?.toolCallId === toolCallId);
    if (!line) return;
    // The menu never got that one, so what was known before it still holds.
    this.tried = this.tried.filter((one) => one !== line.press);
    this.reportNotTaken();
    if (line === this.lines.findLast(({ press }) => press)) this.machineAt ??= line.machineAt;
    line.at = undefined;
    line.isRefused = false;
    line.text = `The phone could not press ${menuKeys ?? "the keys"}.`;
    this.untold = this.untold.filter((one) => one !== line);
  }

  /** The keys pressed so far, for the handover with this ID. */
  handOver(id: string): string[] {
    const notes = this.lines.filter(({ who }) => who === "note");
    // One that is still going out can fail, so the work does not count as told of it yet.
    this.named.set(
      id,
      notes.filter((line) => !this.isGoingOut(line)),
    );
    return notes.map((line) => this.told(line));
  }

  /**
   * That handover began new work, which so knows of these keys. Work that runs already can be about
   * to press one when it is added to it.
   */
  beganWork(id: string): void {
    const known = this.named.get(id) ?? [];
    this.named.delete(id);
    this.untold = this.untold.filter((line) => !known.includes(line));
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.waiting);
    this.named.clear();
    this.end.resolve();
  }

  /** What the other end made of the last key, as far as that is clear by now. */
  private noteNext({ next }: PhoneMenuVerdict): void {
    const last = this.lines.findLast(({ press }) => press);
    if (this.isPerson || next === "another") this.tried = [];
    else if ((next === "refused" || next === "repeat") && this.tried.at(-1) !== next)
      this.tried.push(next);
    // One that only begins again may have taken the key, so that settles nothing.
    const isSettled = next === "refused" || next === "another" || next === "rest";
    if (last?.at !== undefined && last.press?.menuKeys && !this.isPerson && isSettled)
      last.isRefused = next === "refused";
    this.reportNotTaken();
  }

  private reportNotTaken(): void {
    let key: string | undefined;
    let tries = 0;
    let isSameMenu = false;
    let isRefused = false;
    for (const one of this.tried) {
      if (typeof one === "string") {
        isSameMenu = true;
        isRefused ||= one === "refused";
        continue;
      }
      const pressed = menuKeyOf(one);
      if (!pressed) tries = 0;
      else tries = isSameMenu && pressed === key ? tries + 1 : 1;
      key = pressed;
      isSameMenu = isRefused = false;
    }
    // A menu that only begins again may have taken the first key just now.
    const notTaken = isRefused || (isSameMenu && tries > 1) ? tries : 0;
    if (notTaken === this.notTaken) return;
    this.notTaken = notTaken;
    this.options.onNotTaken(notTaken);
  }

  private isStill({ presses, turns }: Moment): boolean {
    return presses === this.presses && turns === this.turns;
  }

  private isGoingOut({ press }: Line): boolean {
    return press !== undefined && press.toolCallId === this.own?.toolCallId;
  }

  /** With what was said right before, since the work has only the order of what was said. */
  private told(note: Line): string {
    const before = this.lines
      .slice(0, this.lines.indexOf(note))
      .findLast(({ who }) => who === "other end");
    const text = this.isGoingOut(note)
      ? `${note.text} The phone has not confirmed it yet.`
      : note.isRefused
        ? `${note.text} The menu turned it down, so it had no effect.`
        : note.text;
    return before ? `${text} It was right after: "${before.text.trim()}"` : text;
  }

  private async read(): Promise<void> {
    if (this.closed || this.paused || !this.lines.length) return;
    if (this.asking) {
      this.isBehind = true;
      return;
    }
    this.asking = true;
    do {
      this.isBehind = false;
      try {
        await this.ask();
      } catch (error) {
        if (!this.closed) this.options.onError(error);
      }
    } while (this.isBehind && !this.closed);
    this.asking = false;
  }

  private async ask(): Promise<void> {
    const { errand, points, language, judge, onVerdict } = this.options;
    const { presses, turns, heardThem, saidAt, machineAt } = this;
    const last = this.lines.findLast(({ press }) => press);
    const startedAt = Date.now();
    this.readAt = startedAt;
    const wanted = errand();
    if (!wanted) return;
    const all = points?.();
    // They are others once the owner has changed what she rings for.
    if (all !== this.points?.all)
      this.points = all && { all, open: all, leads: [], taken: [], spent: [] };
    // Only this reading can hold to it. If it comes to nothing, the key is not likely any more.
    const { likely } = this;
    this.expect(undefined);
    const lastKey = this.lines.findLastIndex(({ who }) => who === "note") + 1;
    // What the other end is still saying comes last, or a menu that she talks over seems to be over.
    const speaking = this.open.get("other end");
    const said = this.lines
      .toSorted((a, b) => Number(a === speaking) - Number(b === speaking))
      .map(({ who, text }) => `${who}: ${text.trim()}`);
    const verdict = await judge({
      errand: wanted,
      points: this.points,
      language,
      before: said.slice(0, lastKey),
      now: said.slice(lastKey),
      pressed: last?.isOwn ? last.press?.menuKeys : undefined,
    });
    if (!verdict || !this.isStill({ presses, turns })) return;
    if (this.points) {
      const { open = this.points.open, leads = [], way } = verdict;
      this.points = { ...this.points, open, leads, way };
    }

    const line = verdict.lineConfidence >= LINE_CONFIDENCE ? verdict.line : "unknown";
    this.isPerson = line === "person";
    this.machineAt = line === "machine" ? { heardThem, saidAt, turns } : undefined;
    // Also of a call that is over by now, as a menu can turn a key down and hang up.
    this.noteNext(verdict);
    if (this.closed) return;
    onVerdict({ ...verdict, latencyMs: Date.now() - startedAt });
    // That it is a machine goes only for what is being said now. She takes anybody for a person anyway.
    // Words that came meanwhile can be a person's, but hardly after two such readings in a row.
    const isSecond = machineAt?.turns === turns;
    if (this.isMachine(isSecond ? heardThem : undefined)) this.tell("machine");
    else if (this.isPerson && this.toldOf) this.tell("person");
    if (!this.canPress({ presses, turns })) return;
    const isRefused = verdict.isRefused === true;
    if (likely && verdict.holds?.includes(likely.key))
      this.decide({ key: likely.key, isRefused: likely.isRefused || isRefused });
    else if (verdict.press) {
      const found = { key: verdict.press, isRefused };
      this.expect(found);
      // What was said meanwhile is read right after this.
      if (!this.isBehind)
        this.waiting = setTimeout(() => {
          if (this.canPress({ presses, turns })) this.decide(found);
        }, NO_MORE_WORDS_MS);
    }
  }

  /** It goes on listening while the phone presses a key, and presses the next one after that. */
  private canPress(decided: Moment): boolean {
    return !this.closed && !this.paused && !this.own && this.isStill(decided);
  }

  private tell(who: "machine" | "person"): void {
    if (who === this.toldOf) return;
    this.toldOf = who;
    this.options.onLine(who, () => this.toldOf === who);
  }

  private expect(likely: PhoneMenuReader["likely"]): void {
    clearTimeout(this.waiting);
    this.likely = likely;
  }

  /** Presses the key, unless that is up to her work, which sees all that was pressed. */
  private decide({ key, isRefused }: NonNullable<PhoneMenuReader["likely"]>): void {
    this.expect(undefined);
    const last = isRefused ? this.lines.findLast(({ press }) => press)?.press : undefined;
    const refused = last && menuKeyOf(last);
    const isRetry = refused === key;
    // Neither way got through.
    if (isRetry && last?.isTone) return;
    // The menu turned a key down, so another one now contradicts that.
    if (refused && !isRetry) return;
    void this.press(key, isRetry);
  }

  private async press(key: MenuKey, isTone: boolean): Promise<void> {
    const { press, onPressed, onError } = this.options;
    const { promise: settled, resolve } = Promise.withResolvers<void>();
    const own = {
      toolCallId: `menu_${crypto.randomUUID()}`,
      presses: this.presses,
      turns: this.turns,
      settled,
    };
    this.own = own;
    try {
      await press(key, own.toolCallId, isTone);
      // Not if somebody else was first after all.
      if (this.lines.some((line) => line.press?.toolCallId === own.toolCallId)) onPressed(key);
    } catch (error) {
      if (!this.closed) onError(error);
    } finally {
      this.own = undefined;
      resolve();
    }
    // What was said meanwhile can want a key already.
    if (this.lines.at(-1)?.who !== "note") void this.read();
  }
}
