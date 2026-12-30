/**
 * Presses the keys of a phone menu while it is still talking.
 *
 * GPT-Live has no tools, and mostly hands a menu over once it has ended. The work that then decides
 * takes seconds, and menus do not wait that long. So on a call that she places, a judge reads what
 * the other end says as it is transcribed, with her errand and the keys that were pressed. Where it
 * is not sure, the menu is left to the work, as it is without this.
 */
import type { MenuKey, PhoneMenuJudge, PhoneMenuVerdict } from "./intent.ts";

/** From here on a person is taken for one, and is read once for each thing they have said. */
const PERSON_CONFIDENCE = 0.8;

type Side = "other end" | "assistant";
type Line = { who: Side | "note"; text: string; press?: KeyPress };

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

export class PhoneMenuReader {
  private readonly lines: Line[] = [];
  /** What each side is still saying. She can talk over a menu, and neither is cut into words by it. */
  private readonly open = new Map<Side, Line>();
  private asking = false;
  /** Something came in while the judge was asked. */
  private isBehind = false;
  private isPerson = false;
  /**
   * How many keys went out, and how many turns the other end has begun. What was decided before the
   * last one can be about a menu that is over, with a person or another menu there by now.
   */
  private presses = 0;
  private turns = 0;
  private isTheirTurn = false;
  /** Tries one after the other for the same menu, and whether it has not taken the last one. */
  private tries = 0;
  private isNotTaken = false;
  /** The key that the phone presses for it now, and when that was decided. */
  private own: (Moment & { toolCallId: string; settled: Promise<void> }) | undefined;
  /** Its keys that the work for this call was not told of when it began. */
  private untold: Line[] = [];
  /** The keys that a handover names, until it is known whether it began any work. */
  private readonly named = new Map<string, readonly Line[]>();
  private paused = false;
  private closed = false;
  private readonly end = Promise.withResolvers<void>();

  constructor(
    private readonly options: {
      /** What she rings for, as it stands now. Without it nothing is pressed. */
      errand: () => string | undefined;
      /** The language she speaks on this call. */
      language: string;
      judge: PhoneMenuJudge;
      /** Has the phone press it. This asks `pressing` first, as for all others. */
      press: (key: MenuKey, toolCallId: string, isTone: boolean) => Promise<void>;
      onVerdict: (verdict: PhoneMenuVerdict & { latencyMs: number }) => void;
      onPressed: (key: MenuKey) => void;
      /** How many tries in a row the menu has not taken, or 0 once that no longer holds. */
      onNotTaken: (tries: number) => void;
      onError: (error: unknown) => void;
    },
  ) {}

  /** Words of either side, as they are transcribed. */
  heard(who: Side, delta: string): void {
    if (this.closed) return;
    if (who === "other end" && delta.trim() && !this.isTheirTurn) {
      this.isTheirTurn = true;
      this.turns += 1;
    }
    const line = this.open.get(who);
    if (line) line.text += delta;
    else if (delta.trim()) {
      const begun = { who, text: delta.trimStart() };
      this.lines.push(begun);
      this.open.set(who, begun);
    }
    if (who === "other end" && delta.trim() && !this.isPerson) void this.read();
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
    if (!isPaused && this.lines.at(-1)?.who !== "note") void this.read();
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
      text: menuKeys
        ? `The assistant pressed ${menuKeys}${isTone ? ", as a tone in the call" : ""}.`
        : "The assistant entered something on the keypad.",
    };
    this.presses += 1;
    this.tries = this.isNotTaken ? this.tries + 1 : 1;
    this.setNotTaken(false);
    this.lines.push(line);
    // What comes after a key is told apart from what led to it.
    this.open.clear();
    if (isOwn) this.untold.push(line);
    return undefined;
  }

  /** The phone could not press them. */
  failed({ toolCallId, menuKeys }: KeyPress): void {
    const line = this.lines.findLast(({ press }) => press?.toolCallId === toolCallId);
    if (!line) return;
    // The menu never got that one.
    this.tries -= 1;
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
    this.named.clear();
    this.end.resolve();
  }

  private setNotTaken(isNotTaken: boolean): void {
    if (isNotTaken === this.isNotTaken) return;
    this.isNotTaken = isNotTaken;
    this.options.onNotTaken(isNotTaken ? this.tries : 0);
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
    const { errand, language, judge, onVerdict } = this.options;
    const { presses, turns } = this;
    const startedAt = Date.now();
    const wanted = errand();
    if (!wanted) return;
    const said = this.lines.map(({ who, text }) => `${who}: ${text.trim()}`);
    const lastKey = this.lines.findLastIndex(({ who }) => who === "note") + 1;
    const verdict = await judge({
      errand: wanted,
      language,
      before: said.slice(0, lastKey),
      now: said.slice(lastKey),
    });
    if (!verdict || this.closed || !this.isStill({ presses, turns })) return;

    this.isPerson = verdict.line === "person" && verdict.lineConfidence >= PERSON_CONFIDENCE;
    onVerdict({ ...verdict, latencyMs: Date.now() - startedAt });
    const isRefused = verdict.next === "refused";
    // A menu that only begins again may have taken the first key just now.
    if (isRefused || (verdict.next === "repeat" && this.tries > 1)) this.setNotTaken(true);
    else if (verdict.next === "another") this.setNotTaken(false);
    // It goes on listening while the phone presses a key, and presses the next one after that.
    if (!verdict.press || this.own) return;
    const last = this.lines.findLast(({ press }) => press)?.press;
    // Whether it was stated to be a menu's key or not. Pauses are no keys.
    const isRetry = isRefused && last?.digits.replaceAll(/[wW,]/gu, "") === verdict.press;
    // Neither way got through. What to do about it is up to her work, which sees both.
    if (isRetry && last?.isTone) return;
    void this.press(verdict.press, isRetry);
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
