export const HAS_CONVERSATION =
  "Your other computer has the conversation now. Click or type here to go on.";
export const IS_IN_CALL =
  "Your other computer is in a call. What you write here is sent as soon as it ends.";
const KEY = "overseer.desktop.resting";
const READ_MS = 10_000;

/**
 * All computers of the owner go on with the same part of the conversation, and only one of them can
 * hold it. This knows when another one does. Until this one is connected again, the chat is read
 * now and then, because nothing arrives by itself.
 */
export function createOtherComputer(options: {
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  /** Whether the owner looks at this window as the app starts. */
  isInUse: boolean;
  isHidden(): boolean;
  /** Says it in the chat. */
  say(notice: string): void;
  /** Reads what is new in the chat. */
  read(): Promise<unknown>;
  connect(): unknown;
}) {
  const { storage } = options;
  let isResting = storage.getItem(KEY) !== null && !options.isInUse;
  let isInCall = false;

  function read() {
    if ((isResting || isInCall) && !options.isHidden()) void options.read().catch(() => {});
  }
  setInterval(read, READ_MS);

  return {
    /**
     * This computer leaves the conversation to the other one until the owner uses it again. Two
     * that connect by themselves would displace each other for ever. An app that starts by itself,
     * for example after an update, does not take it back either.
     */
    get isResting() {
      return isResting;
    },
    /** The other computer took the conversation over. */
    tookOver() {
      isResting = true;
      storage.setItem(KEY, "1");
      options.say(HAS_CONVERSATION);
    },
    /** This one was refused because of the other one's call. The connection is tried on. */
    keptOut() {
      isInCall = true;
      options.say(IS_IN_CALL);
    },
    connected() {
      isInCall = false;
      storage.removeItem(KEY);
    },
    /** The owner clicks or types here, or brings the window to the front. */
    used() {
      if (!isResting) return;
      isResting = false;
      storage.removeItem(KEY);
      options.connect();
    },
    read,
  };
}
