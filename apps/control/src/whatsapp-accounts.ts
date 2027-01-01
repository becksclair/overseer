/**
 * WhatsApp can serve two accounts for the owner: the one of their own number, and the one of the
 * number that she writes from. With a single account, nothing here names one.
 */
const OWNERS = "own";
const HERS = "kate";
export const ACCOUNT_ARGUMENT = "account";

/** What a turn hears of the two, for the model to choose with. */
export const TWO_ACCOUNTS = `Overseer has a WhatsApp number of its own: the account ${HERS}, beside the owner's (${OWNERS}). It writes to the owner from ${HERS} and to other people from ${OWNERS}, unless the owner asks otherwise. Whoever reads, drafts or confirms a message has to name its account each time.`;

/**
 * The account that an event, a subscription or a message belongs to. Nothing for the owner's own,
 * which is the one that a call reads and writes without the argument.
 */
export const accountOf = ({ account }: { account?: unknown }): string | undefined =>
  typeof account === "string" && account !== OWNERS ? account : undefined;

/**
 * Whether the owner and she write to each other in this direct chat. Only the connector knows, and
 * it says so in the row of the chat, as the other account of the same person. That can be missing
 * from one read and there in the next, so it is asked for each message anew.
 */
export const isBetweenUs = (
  account: string | undefined,
  { peer_account: peer }: { peer_account?: string | null | undefined },
): boolean => (account === undefined ? peer === HERS : account === HERS && peer === OWNERS);
