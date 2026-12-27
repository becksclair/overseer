/** Whether the card that was answered is still up, and so shows by itself what went wrong. */
export type StillUp = () => boolean;

/** Follows the card that waits in one place of an app. */
export function createAnsweredCard() {
  let waiting: string | undefined;
  /** Counts the cards that came to wait here, also one that comes back. */
  let opening = 0;
  return {
    /** Notes what waits there now. The rest belongs to what is rendered with it. */
    show(id: string | undefined): { opening: number; stillUp: StillUp } {
      if (id !== undefined && id !== waiting) opening += 1;
      waiting = id;
      const shown = opening;
      return { opening, stillUp: () => waiting !== undefined && shown === opening };
    },
  };
}
