import type { ConversationAttention } from "@overseer/protocol";

/** The daemon takes a device for used for a minute after it last heard so. */
const REPEAT_MS = 30_000;

/**
 * Tells the daemon whether the owner is at this device and which cards they have in front of them,
 * so that a card alerts them where they are and not where they already see it.
 */
export function createAttentionReporter(options: {
  isHere: () => boolean;
  /** The cards in view, if the owner is here. */
  cards: () => string[];
  send: (message: ConversationAttention) => Promise<{ sent: boolean }>;
}) {
  let isConnected = false;
  let told: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function tell() {
    clearTimeout(timer);
    if (!isConnected) return;
    const here = options.isHere();
    const cards = here ? options.cards() : [];
    const now = JSON.stringify([here, cards]);
    timer = setTimeout(() => {
      if (options.isHere()) told = undefined;
      tell();
    }, REPEAT_MS);
    if (now === told) return;
    told = now;
    const failed = () => {
      if (told === now) told = undefined;
    };
    options
      .send({ type: "conversation.attention", here, cards })
      .then(({ sent }) => sent || failed(), failed);
  }
  return {
    /** Call it whenever either may have changed. */
    check: tell,
    connected() {
      isConnected = true;
      told = undefined;
      tell();
    },
    disconnected() {
      isConnected = false;
      clearTimeout(timer);
    },
  };
}
