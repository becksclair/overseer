import type { UnsentMessage, UnsentStore } from "@overseer/ui/outbox";

/** All of them are kept together, since the shared store has the messages of one owner only. */
const THIS_COMPUTER = "this computer";
type Kept = UnsentMessage & { overseer: string };

/**
 * Keeps unsent messages for each Overseer that this computer was connected to. What waits for one
 * is still there when the owner comes back from another.
 */
export function unsentForEach(store: UnsentStore): UnsentStore {
  let others: Kept[] | undefined;
  async function write(own: Kept[]) {
    if (!others) throw new Error("What is stored was not read yet");
    return store.save(THIS_COMPUTER, [...others, ...own]);
  }
  return {
    async load(overseer) {
      const all = (await store.load(THIS_COMPUTER)) as Kept[];
      others = all.filter((message) => message.overseer !== overseer);
      return all.filter((message) => message.overseer === overseer);
    },
    save: (overseer, messages) => write(messages.map((message) => ({ ...message, overseer }))),
    /** Removes only those of the Overseer that was loaded. */
    clear: () => write([]),
  };
}
