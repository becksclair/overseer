import type { Claim } from "./hindsight-recall.ts";

/** Each dated turn keeps its own attribution. A claim can refer to an
 * already displayed turn by number, even when both were ranked hits. */
export function withLater(claims: Claim[], following?: Map<Claim, Claim[]>) {
  if (!following?.size) return claims;
  // Keep the search order. Even a low-ranked result can double as
  // supporting context for an earlier hit.
  const ordered = [
    ...new Set([...claims, ...claims.flatMap((claim) => following.get(claim) ?? [])]),
  ];
  const numbers = new Map(ordered.map((claim, i) => [claim, i + 1]));
  return ordered.map((claim, i) => {
    const later =
      i < claims.length ? following.get(claim)?.map((turn) => numbers.get(turn)!) : undefined;
    return Object.assign(
      {},
      claim,
      { entry: i + 1 },
      later?.length ? { later } : {},
      i >= claims.length ? { linkedOnly: true as const } : {},
    );
  });
}
