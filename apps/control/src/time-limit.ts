/** Whether this takes longer. It goes on in any case. */
export async function isSlowerThan(done: Promise<unknown>, ms: number): Promise<boolean> {
  const { promise: late, resolve } = Promise.withResolvers<true>();
  const timer = setTimeout(resolve, ms, true);
  try {
    return await Promise.race([done.then(() => false), late]);
  } finally {
    clearTimeout(timer);
  }
}
