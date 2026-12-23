/**
 * time-index.ts — values found by a name and a time near theirs.
 *
 * The same instant worked out by two sums differs in its last decimals, and a key made by rounding it
 * (`toFixed(3)`) comes out as two whenever it lies on a half: one of a thousand at random, and most of
 * an aligner's, whose times end in 5 ms. So a time is not part of a key: it is looked up near itself.
 */
export class TimeIndex<V> {
  private readonly cells = new Map<string, { t: number; v: V }[]>();

  /** `within`: how many seconds apart two times may be and be one. */
  constructor(private readonly within: number) {}

  private cell = (name: string, n: number): string => `${n}|${name}`;

  add(name: string, t: number, v: V): void {
    const key = this.cell(name, Math.floor(t / this.within));
    const at = this.cells.get(key);
    if (at) at.push({ t, v }); else this.cells.set(key, [{ t, v }]);
  }

  /** What was added under the name near `t`: earlier cells first, in a cell in the order added. */
  near(name: string, t: number): V[] {
    const n = Math.floor(t / this.within), out: V[] = [];
    // a cell is `within` wide, so what is near lies in this one or one beside it
    for (const k of [n - 1, n, n + 1]) {
      for (const x of this.cells.get(this.cell(name, k)) ?? []) if (Math.abs(x.t - t) <= this.within) out.push(x.v);
    }
    return out;
  }
}
