/** Whether the card that was answered is still up, and so shows by itself what went wrong. */
export type StillUp = () => boolean;

/** Follows the card that waits in one place of an app. */
export function createAnsweredCard() {
  let up: { id: string } | undefined;
  return {
    /** Notes the card that waits there now. One that comes back later has lost what it showed. */
    show(id: string | undefined) {
      if (up?.id !== id) up = id === undefined ? undefined : { id };
    },
    /** Asked when an answer to the card of now goes out. */
    stillUp(): StillUp {
      const answered = up;
      return () => answered !== undefined && answered === up;
    },
  };
}
