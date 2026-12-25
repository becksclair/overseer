/**
 * Prints `LINGERED` if something keeps this process open for 3 s after its work is done. It counts
 * its own turns of 100 ms, so a machine that does not let it run takes none of them.
 */
export function noticeLingering() {
  let turns = 0;
  setInterval(() => {
    if (++turns === 30) console.log("LINGERED");
  }, 100).unref();
}
