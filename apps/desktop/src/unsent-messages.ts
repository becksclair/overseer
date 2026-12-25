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
  return {
    async load(overseer) {
      const all = (await store.load(THIS_COMPUTER)) as Kept[];
      others = all.filter((message) => message.overseer !== overseer);
      return all.filter((message) => message.overseer === overseer);
    },
    async save(overseer, messages) {
      if (!others) throw new Error("What is stored was not read yet");
      const own = messages.map((message) => ({ ...message, overseer }));
      await store.save(THIS_COMPUTER, [...others, ...own]);
    },
  };
}
