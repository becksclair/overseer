/**
 * Plays only some of a scene's numbered beats, for a call of a minute instead of three while
 * something is still changing. The whole scene is what proves it in the end.
 */

/** Leaves the greeting and the goodbye room. */
const EXTRA_SECONDS = 20;
const SECONDS_PER_BEAT = 18;

export const beatsSeconds = (beats: readonly number[]) =>
  EXTRA_SECONDS + SECONDS_PER_BEAT * beats.length;

/** "1,4-6" is beats 1, 4, 5 and 6. */
export function parseBeats(value: string): number[] {
  const beats = value.split(",").flatMap((part) => {
    const range = /^(\d+)(?:-(\d+))?$/u.exec(part.trim());
    const [from, to] = [Number(range?.[1]), Number(range?.[2] ?? range?.[1])];
    if (!range || from < 1 || to < from || to > 99)
      throw new Error(`--beats takes numbers and ranges such as 1,4-6, not "${value}"`);
    return Array.from({ length: to - from + 1 }, (_, index) => from + index);
  });
  return [...new Set(beats)].toSorted((a, b) => a - b);
}

/** The scene with only these beats, numbered again so that nothing looks left out. */
export function withBeats(scene: string, beats: readonly number[]): string {
  const all: number[] = [];
  const kept: string[] = [];
  /** The beat a line belongs to. A beat runs on through its indented lines. */
  let beat: number | undefined;
  for (const line of scene.split("\n")) {
    const numbered = /^(\d+)(\.\s.*)$/u.exec(line);
    if (numbered) all.push((beat = Number(numbered[1])));
    else if (line && !/^\s/u.test(line)) beat = undefined;
    if (beat !== undefined && !beats.includes(beat)) continue;
    kept.push(numbered ? `${beats.indexOf(beat!) + 1}${numbered[2]}` : line);
  }
  const missing = beats.filter((wanted) => !all.includes(wanted));
  if (missing.length)
    throw new Error(
      all.length
        ? `The scene has beats ${all.join(", ")}, not ${missing.join(", ")}`
        : "The scene has no numbered beats, so --beats cannot shorten it",
    );
  return kept.join("\n");
}
