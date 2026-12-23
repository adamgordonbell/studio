/** heaviest-chain.ts — of things that were in one order and are now wanted in another, which stay put. */

/**
 * The indexes of the heaviest run of `items`, taken in the order given, in which each one `follows` the one
 * before it. What is left out has to move, so the weight is what moving an item costs.
 */
export function heaviestChain<T>(items: readonly T[], follows: (item: T, before: T) => boolean, weight: (item: T) => number): number[] {
  const best = items.map(weight), prev = items.map(() => -1);
  let end = -1;
  items.forEach((item, i) => {
    const own = best[i];
    for (let j = 0; j < i; j++) if (best[j] + own > best[i] && follows(item, items[j])) { best[i] = best[j] + own; prev[i] = j; }
    if (end < 0 || best[i] > best[end]) end = i;
  });
  const out: number[] = [];
  for (let i = end; i >= 0; i = prev[i]) out.unshift(i);
  return out;
}
