import type {
  LockedExchange as Exchange,
  LockedRequestReader,
  UsageOwner,
} from "@overseer/provider-openai";
import { REDACTED_PASSPHRASE_MARKER } from "@overseer/protocol";
import { normalizeSpokenTokens, within } from "./phone-line-passphrase.ts";
import type { PhoneTrustGate } from "./phone-trust-gate.ts";

type Said = {
  role: "user" | "assistant";
  text: string;
  providerSessionId: string;
  startMs: number;
};

/** What the caller says after the unlock waits for the reading, so it has to end. */
const READ_LIMIT_MS = 8_000;
const PASSPHRASE = "[passphrase]";

/**
 * What is said on the phone line until its owner opens it. It stays in memory, and nothing but one
 * reader is given it, once the passphrase was right. The rest of the daemon only gets what that found.
 */
export class LockedExchange {
  #said: Said[] = [];

  constructor(private readonly gate: Pick<PhoneTrustGate, "maskPassphrase">) {}

  add(turn: Said): void {
    this.#said.push(turn);
  }

  clear(): void {
    this.#said = [];
  }

  /** Whether the caller said anything besides the passphrase on these connections. */
  async saidMore(isOfCall: (providerSessionId: string) => boolean): Promise<boolean> {
    return hasMore((await this.#read(isOfCall)).turns);
  }

  /**
   * What they still want of all they said, or undefined if they want nothing. Rejects if nobody can
   * tell. The words are gone after this.
   */
  async takeRequest(
    isOfCall: (providerSessionId: string) => boolean,
    read: LockedRequestReader | undefined,
    owner?: UsageOwner,
  ): Promise<string | undefined> {
    const reading = this.#read(isOfCall);
    this.clear();
    const exchange = await reading;
    if (!hasMore(exchange.turns)) return;
    if (!read) throw new Error("Nothing can read what was said on the locked line");
    const request = await within(
      READ_LIMIT_MS,
      read(exchange, owner),
      "What was said on the locked line could not be read in time",
    );
    if (request === undefined) return;
    if (request.includes(PASSPHRASE) || (await this.gate.maskPassphrase(request)) !== request)
      throw new Error("The request of the locked line still had the passphrase in it");
    return request;
  }

  async #read(isOfCall: (providerSessionId: string) => boolean): Promise<Exchange> {
    // A turn is over only after a silence, so an earlier one of the other side can come in later.
    const legs = [...new Set(this.#said.map(({ providerSessionId }) => providerSessionId))];
    const said = this.#said
      .filter(({ providerSessionId }) => isOfCall(providerSessionId))
      .toSorted(
        (a, b) =>
          legs.indexOf(a.providerSessionId) - legs.indexOf(b.providerSessionId) ||
          a.startMs - b.startMs,
      );
    let passphrase = "";
    const turns = await Promise.all(
      said.map(async ({ role, text }) => {
        const parts = (await this.gate.maskPassphrase(text)).split(REDACTED_PASSPHRASE_MARKER);
        passphrase ||= maskedWords(text, parts);
        return { role, text: parts.join(PASSPHRASE) };
      }),
    );
    return { passphrase, turns };
  }
}

/** The words that were taken out between these parts of the text, each time the same ones. */
function maskedWords(text: string, parts: readonly string[]): string {
  if (parts.length < 2) return "";
  const words = normalizeSpokenTokens(text);
  const [before = 0, ...others] = parts.map((part) => normalizeSpokenTokens(part).length);
  const left = others.reduce((sum, count) => sum + count, before);
  return words.slice(before, before + (words.length - left) / (parts.length - 1)).join(" ");
}

const hasMore = (turns: Exchange["turns"]) =>
  turns.some(
    ({ role, text }) =>
      role === "user" && normalizeSpokenTokens(text.replaceAll(PASSPHRASE, " ")).length > 0,
  );
