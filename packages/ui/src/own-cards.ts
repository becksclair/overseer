import type { VoiceLocale } from "@overseer/protocol";

/** Whether the card that was answered is still up, and so shows by itself what went wrong. */
export type StillUp = () => boolean;
export type OwnCards = ReturnType<typeof createOwnCards>;

/**
 * The cards of this device's own leg, each in its place of the app. A place says here what it
 * shows, and nothing else keeps a list of what waits. `onChange` runs after each change.
 */
export function createOwnCards(onChange: () => void) {
  const places: { cardId?: string | undefined; isWaiting: boolean; clear(): void }[] = [];
  let language: VoiceLocale | undefined;
  return {
    /** What the cards of this leg are shown in, which is the language of its persona. */
    language: () => language,
    /** There is a connection to this leg. An older service does not name the language. */
    connected(session: { cardLanguage?: VoiceLocale | undefined }) {
      language = session.cardLanguage;
    },
    /** A place for one card at a time. `clear` empties it. */
    place(clear: () => void) {
      const place: (typeof places)[number] = { isWaiting: false, clear };
      places.push(place);
      let waiting: string | undefined;
      /** Counts the cards that came to wait here, also one that comes back. */
      let opening = 0;
      return {
        /** Notes what is there now. A card with another `version` is another one to answer. */
        show(cardId: string | undefined, isPending: boolean, version = "") {
          const isWaiting = cardId !== undefined && isPending;
          const next = isWaiting ? `${cardId} ${version}` : undefined;
          if (next !== undefined && next !== waiting) opening += 1;
          waiting = next;
          Object.assign(place, { cardId, isWaiting });
          onChange();
          const shown = opening;
          const stillUp: StillUp = () => waiting !== undefined && shown === opening;
          return { opening, stillUp };
        },
        opening: () => opening,
      };
    },
    /** The cards that wait for the owner's answer. */
    waiting: () => places.flatMap(({ cardId, isWaiting }) => (isWaiting ? cardId! : [])),
    /** Whether a card is on the screen, also with what became of it. */
    has: (cardId: string) => places.some((place) => place.cardId === cardId),
    /** Takes a card off the screen, as another part of the app says what became of it. */
    remove(cardId: string) {
      for (const place of places) if (place.cardId === cardId) place.clear();
    },
  };
}
