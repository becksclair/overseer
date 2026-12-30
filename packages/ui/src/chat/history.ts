import type { ConversationCall, ConversationDevice } from "@overseer/protocol";
import { transact } from "./device-storage.ts";
import type { Entry } from "./records.ts";

type Position = { since: number; own?: string; before: string | null; through: string };
export type HistoryCopy = Position & {
  devices: ConversationDevice[];
  calls: ConversationCall[];
  entries: Entry[];
};

export type Saved =
  | { position: Position | undefined }
  | { entries: Entry[] }
  | { device: ConversationDevice }
  | { account: ConversationCall };

export interface HistoryStore {
  read(owner: string): Promise<Saved[]>;
  write(owner: string, replace: boolean, changes: Map<string, Saved>): Promise<unknown>;
  clear(): Promise<unknown>;
}

const range = (owner: string) => IDBKeyRange.bound([owner], [owner, []]);
export const deviceHistory: HistoryStore = {
  read: (owner) => transact("history", "readonly", (store) => store.getAll(range(owner))),
  write: (owner, replace, changes) =>
    transact("history", "readwrite", (store) => {
      if (replace) store.delete(range(owner));
      let last!: IDBRequest<IDBValidKey>;
      for (const [key, value] of changes) last = store.put(value, [owner, key]);
      return last;
    }),
  clear: () => transact("history", "readwrite", (store) => store.clear()),
};

export function createHistory(owner: string, store: HistoryStore) {
  let changes = new Map<string, Saved>();
  let replace = false;
  let writing = Promise.resolve();
  let active = true;
  let page = 0;
  function flush() {
    if (!active || !changes.size) return;
    const batch = changes;
    const reset = replace;
    changes = new Map();
    replace = false;
    writing = writing.then(async () => {
      if (!active) return;
      try {
        await store.write(owner, reset, batch);
      } catch (error) {
        console.error("Could not save conversation history", error);
      }
    });
  }
  function put(key: string, value: Saved) {
    if (!changes.size) queueMicrotask(flush);
    changes.set(key, value);
  }
  return {
    async read(): Promise<HistoryCopy | undefined> {
      const rows = new Map<string, Entry>();
      const devices: ConversationDevice[] = [];
      const calls: ConversationCall[] = [];
      let position: Position | undefined;
      for (const item of await store.read(owner)) {
        if ("position" in item) position = item.position;
        else if ("entries" in item) {
          for (const entry of item.entries) {
            const previous = rows.get(entry.row.id);
            if (!previous || entry.last >= previous.last) rows.set(entry.row.id, entry);
          }
        } else if ("device" in item) devices.push(item.device);
        else calls.push(item.account);
      }
      return position && { ...position, entries: Array.from(rows.values()), devices, calls };
    },
    replace() {
      changes.clear();
      replace = true;
      page = 0;
      put("position", { position: undefined });
    },
    position: (position: Position) => put("position", { position }),
    page: (entries: Entry[]) => put("page:" + page++, { entries }),
    row: (entry: Entry) => put("row:" + entry.row.id, { entries: [entry] }),
    device: (device: ConversationDevice) => put("device:" + device.sessionId, { device }),
    call: (account: ConversationCall) => put("call:" + account.call.callId, { account }),
    async clear() {
      active = false;
      await writing;
      await store.clear();
    },
  };
}
