import type { Claim } from "./hindsight-recall.ts";

/** Each dated turn keeps its own attribution. A claim can refer to an
 * already displayed turn by number, even when both were ranked hits. */
export function withLater(claims: Claim[], following?: Map<Claim, Claim[]>) {
  if (!following?.size) return claims;
  const numbers = new Map<Claim, number>();
  const ordered: Claim[] = [];
  const add = (claim: Claim) => {
    if (!numbers.has(claim)) {
      ordered.push(claim);
      numbers.set(claim, ordered.length);
    }
  };
  const ranked = new Set(claims);
  for (const claim of claims) {
    add(claim);
    for (const turn of following.get(claim) ?? []) if (!ranked.has(turn)) add(turn);
  }
  return ordered.map((claim, i) => {
    const later = following.get(claim)?.flatMap((turn) => numbers.get(turn) ?? []);
    return Object.assign({}, claim, { entry: i + 1 }, later?.length ? { later } : {});
  });
}
