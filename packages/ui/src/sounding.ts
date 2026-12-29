/** What plays now. Of the app's own voices only one is heard at a time. */
export type Sound = { stop: () => void };

let sounding: Sound | undefined;

/** Stops whatever plays, so that this can. */
export function takeOver(next: Sound) {
  sounding?.stop();
  sounding = next;
}

export const isSounding = (sound: Sound) => sounding === sound;

/** This one is over. Another one that has taken over goes on. */
export function fallSilent(sound: Sound) {
  if (sounding === sound) sounding = undefined;
}
