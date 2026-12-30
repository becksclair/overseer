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

/** Keys that are about to go to the phone, whoever decided it. */
export type KeyPress = {
  toolCallId: string;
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
  /** What the judge said is about a menu that is over once keys went out. */
  private presses = 0;
  /** The key that the phone presses for it now, and how many had gone out when that was decided. */
  private own: { toolCallId: string; presses: number } | undefined;
  /** Its last keys that the work for this call was not told of. */
  private untold: Line[] = [];
  private closed = false;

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
      onError: (error: unknown) => void;
    },
  ) {}

  /** Words of either side, as they are transcribed. */
  heard(who: Side, delta: string): void {
    if (this.closed) return;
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
    this.open.delete(who);
    if (who === "other end" && this.isPerson) void this.read();
  }

  /**
   * Asked right before keys go out. They do not if a key for the same menu went out that whoever
   * asks could not know of. Then this returns what was pressed, and the next time they do.
   */
  pressing(press: KeyPress): readonly string[] | undefined {
    const { toolCallId, menuKeys, isNumber, isTone } = press;
    const isOwn = toolCallId === this.own?.toolCallId;
    if (isOwn && this.own?.presses !== this.presses) return [];
    if (!isOwn && !isNumber && this.untold.length > 0)
      return this.untold.splice(0).map((line) => this.told(line));

    const line: Line = {
      who: "note",
      press,
      text: menuKeys
        ? `The assistant pressed ${menuKeys}${isTone ? ", as a tone in the call" : ""}.`
        : "The assistant entered something on the keypad.",
    };
    this.presses += 1;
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
    line.text = `The phone could not press ${menuKeys ?? "the keys"}.`;
    this.untold = this.untold.filter((one) => one !== line);
  }

  /** The keys pressed so far, for the work that goes on from here. It knows of them from then on. */
  handOver(): string[] {
    this.untold = [];
    return this.lines.filter(({ who }) => who === "note").map((line) => this.told(line));
  }

  close(): void {
    this.closed = true;
  }

  /** With what was said right before, since the work has only the order of what was said. */
  private told(note: Line): string {
    const before = this.lines
      .slice(0, this.lines.indexOf(note))
      .findLast(({ who }) => who === "other end");
    return before ? `${note.text} It was right after: "${before.text.trim()}"` : note.text;
  }

  private async read(): Promise<void> {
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
    const { presses } = this;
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
    if (!verdict || this.closed || presses !== this.presses) return;

    this.isPerson = verdict.line === "person" && verdict.lineConfidence >= PERSON_CONFIDENCE;
    onVerdict({ ...verdict, latencyMs: Date.now() - startedAt });
    // It goes on listening while the phone presses a key, and presses the next one after that.
    if (!verdict.press || this.own) return;
    const tries = verdict.isAgain ? this.triesOf(verdict.press) : 0;
    // Neither way got through. What to do about it is up to her work, which sees both.
    if (tries < 2) void this.press(verdict.press, tries > 0);
  }

  /** How often this key went out last, one time after the other. */
  private triesOf(key: MenuKey): number {
    const presses = this.lines.flatMap(({ press }) => press ?? []);
    return presses.length - 1 - presses.findLastIndex(({ menuKeys }) => menuKeys !== key);
  }

  private async press(key: MenuKey, isTone: boolean): Promise<void> {
    const { press, onPressed, onError } = this.options;
    const own = { toolCallId: `menu_${crypto.randomUUID()}`, presses: this.presses };
    this.own = own;
    try {
      await press(key, own.toolCallId, isTone);
      // Not if somebody else was first after all.
      if (this.lines.some((line) => line.press?.toolCallId === own.toolCallId)) onPressed(key);
    } catch (error) {
      if (!this.closed) onError(error);
    } finally {
      this.own = undefined;
    }
    // What was said meanwhile can want a key already.
    if (!this.closed && this.lines.at(-1)?.who !== "note") void this.read();
  }
}
