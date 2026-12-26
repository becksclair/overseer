/**
 * How many times more work it is to handle four times as much: about 4 if it is linear and 16 if it
 * is quadratic. Compare it with 8. It counts the processor's time, for both sizes in turn on the
 * same machine, so neither the machine's speed nor what else it is doing matters.
 */
export async function growth(work: (size: number) => unknown, size: number): Promise<number> {
  const spent = async (much: number) => {
    const before = process.cpuUsage();
    for (let time = 0; time < 5; time++) await work(much);
    const { user, system } = process.cpuUsage(before);
    return user + system;
  };
  // The fastest runs count: the first ones are not compiled yet, and memory is cleaned up now and
  // then. Work that is clearly linear needs no more of them.
  let small = Infinity;
  let large = Infinity;
  for (let run = 0; run < 20 && !(run >= 5 && large / small < 6); run++) {
    small = Math.min(small, await spent(size));
    large = Math.min(large, await spent(size * 4));
  }
  return large / small;
}
