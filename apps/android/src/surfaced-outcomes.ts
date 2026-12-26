const PREFIX = "overseer.lateOutcomeDelivery:";
const SURFACED = "1";

/** Without storage a result can be shown again after a restart, which loses nothing. */
function quietly(work: () => void) {
  try {
    work();
  } catch (error) {
    console.error(error);
  }
}

/**
 * The late results that the chat has shown, so that each is shown once. Only their IDs are stored,
 * and earlier versions of the app stored the results themselves.
 */
export function createSurfacedOutcomes(
  storage: Pick<Storage, "getItem" | "key" | "length" | "removeItem" | "setItem">,
) {
  const surfaced = new Set<string>();

  function forEachKey(work: (key: string) => void) {
    quietly(() => {
      const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index)!);
      for (const key of keys) if (key.startsWith(PREFIX)) quietly(() => work(key));
    });
  }
  forEachKey((key) => {
    surfaced.add(key.slice(PREFIX.length));
    if (storage.getItem(key) !== SURFACED) storage.setItem(key, SURFACED);
  });

  return {
    /** Returns whether it was not shown before. */
    add(deliveryId: string): boolean {
      if (surfaced.has(deliveryId)) return false;
      surfaced.add(deliveryId);
      quietly(() => storage.setItem(PREFIX + deliveryId, SURFACED));
      return true;
    },
    clear() {
      surfaced.clear();
      forEachKey((key) => storage.removeItem(key));
    },
  };
}
