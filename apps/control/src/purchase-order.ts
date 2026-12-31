import { PURCHASE_CARD_TOOL } from "@overseer/protocol";

/** How an order is made after a yes that came once the call which asked was over. */
export const ORDER_AGAIN = `Much can have changed since then, so open it in the shop again, and fill the cart again if it is gone. Right before the click call ${PURCHASE_CARD_TOOL}. If the page still shows all of it as approved, give the same arguments word for word, and you have their approval without another card. If anything is different, give what the page shows now and say in \`changed\` what that is, and they get a new card.`;

/** Where a job puts the ID of an approval to hand its one click over. */
export const HAND_OVER_FIELD = "purchase_approval";

/** Where the ID goes for a later look at what became of the purchase. */
export const LOOK_FIELD = "look_after_purchase";

/** What a question about a purchase asks for. */
export type PurchaseOrder = {
  shop: string;
  /** Each with its quantity, in one line. */
  items: string;
  /** With its currency, as the card shows it. */
  price: string;
  /** Only for display. The price used to compare orders stays the same. */
  localPrice?: Record<"es-ES" | "it-IT", string>;
};

const SITE = /(?:https?:\/\/)?((?:[\p{L}\p{N}-]+\.)+\p{L}{2,})(?:[:/?#][^\s),;]*)?/giu;

/** Without what two readers of one page write differently: case, spaces and punctuation. */
const plain = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, " ")
    .trim();

const sitesOf = (shop: string) =>
  [...new Set(Array.from(shop.matchAll(SITE), ([, host]) => host!.toLowerCase()))]
    .map((host) => host.replace(/^www\./u, ""))
    .toSorted()
    .join(" ");

/** By their sites if both name one, and otherwise by the names alone. */
export function isSameShop(one: string, other: string) {
  const [site, otherSite] = [sitesOf(one), sitesOf(other)];
  if (site && otherSite) return site === otherSite;
  return plain(one.replace(SITE, " ")) === plain(other.replace(SITE, " "));
}

/**
 * Whether both can be one order: from the same shop, at the same total. The items, the delivery and
 * the rest are in the words of whoever asks, who may count delivery as an item, so a reader compares
 * those.
 */
export const mayBeSameOrder = (
  one: Pick<PurchaseOrder, "shop" | "price">,
  other: Pick<PurchaseOrder, "shop" | "price">,
) => one.price === other.price && isSameShop(one.shop, other.shop);
