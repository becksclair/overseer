/**
 * How many times more work it is to handle four times as much: about 4 if it is linear and 16 if it
 * is quadratic. Compare it with 8. It counts the processor's time, for both sizes in turn on the
 * same machine, so neither the machine's speed nor what else it is doing matters.
 *
 * The time of the whole process counts, so the collector and the compiler are in it too. The small
 * size is therefore done four times as often as the large one: linear work takes both equally long,
 * and what the others use in that time falls on both alike.
 *
 * `prepare` makes what the work is done on, once for each size and before anything is timed, so that
 * only the work is counted. The work is done many times over and must cost the same each time.
 */
export async function growth<Input>(
  size: number,
  prepare: (size: number) => Input,
  work: (input: Input) => unknown,
): Promise<number> {
  const once = prepare(size);
  const fourTimes = prepare(size * 4);
  const spent = async (input: Input, times: number) => {
    const before = process.cpuUsage();
    for (let time = 0; time < times; time++) await work(input);
    const { user, system } = process.cpuUsage(before);
    return user + system;
  };
  // Long enough, in microseconds, that a burst of another thread is a small part of it.
  let times = 1;
  while ((await spent(fourTimes, times)) < 20_000) {
    times *= 2;
    if (times > 2 ** 20) throw new Error("This work takes no processor time of its own to compare");
  }

  // The fastest runs count: the first ones are not compiled yet, and memory is cleaned up now and
  // then. Work that is clearly linear needs no more of them.
  let small = Infinity;
  let large = Infinity;
  for (let run = 0; run < 20 && !(run >= 5 && large / small < 1.5); run++) {
    small = Math.min(small, await spent(once, times * 4));
    large = Math.min(large, await spent(fourTimes, times));
  }
  return (large / small) * 4;
}
