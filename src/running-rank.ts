/** First index in `sorted` whose element fails `predicate`; `predicate` must hold for a prefix of the array. */
function partitionPoint(sorted: readonly number[], predicate: (value: number) => boolean): number {
  let lo = 0, hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (predicate(sorted[mid]!)) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/**
 * A growing multiset over a value domain known up front, with logarithmic insertion and midrank lookups (a Fenwick tree
 * over the distinct domain values) plus an exact count and a compensated running sum for the mean. Replaces one SQL
 * aggregate per row (`count(*)`, `avg(x)`, `sum(x<v-eps)`, `sum(abs(x-v)<=eps)`) over a time-ordered history.
 */
export class RunningRank {
  readonly #values: number[];
  readonly #tree: number[];
  #count = 0;
  #sum = 0;
  #error = 0;

  constructor(domain: Iterable<number>) {
    this.#values = [...new Set(domain)].sort((a, b) => a - b);
    this.#tree = new Array<number>(this.#values.length + 1).fill(0);
  }

  get count(): number { return this.#count; }

  /** Mean of the added values (Kahan-Babuska-Neumaier summation, as SQLite's `avg`), or null when empty. */
  get mean(): number | null { return this.#count ? (this.#sum + this.#error) / this.#count : null; }

  add(value: number): void {
    const index = partitionPoint(this.#values, x => x < value);
    if (this.#values[index] !== value) throw new RangeError("RunningRank value is outside its domain");
    for (let i = index + 1; i < this.#tree.length; i += i & -i) this.#tree[i]!++;
    this.#count++;
    const total = this.#sum + value;
    this.#error += Math.abs(this.#sum) >= Math.abs(value) ? (this.#sum - total) + value : (value - total) + this.#sum;
    this.#sum = total;
  }

  reset(): void {
    this.#tree.fill(0);
    this.#count = 0; this.#sum = 0; this.#error = 0;
  }

  /**
   * Counts with the exact floating-point predicates of `sum(x < value - epsilon)` and `sum(abs(x - value) <= epsilon)`.
   * Both sets are contiguous in sorted order because subtraction and rounding are monotone.
   */
  midrank(value: number, epsilon: number): { below: number; tied: number } {
    const threshold = value - epsilon;
    const below = this.#prefix(partitionPoint(this.#values, x => x < threshold));
    const start = partitionPoint(this.#values, x => x - value < -epsilon);
    const end = partitionPoint(this.#values, x => x - value <= epsilon);
    return { below, tied: end > start ? this.#prefix(end) - this.#prefix(start) : 0 };
  }

  /** Midrank share of added values at or below `value`, or null when empty. */
  percentile(value: number, epsilon: number): number | null {
    if (!this.#count) return null;
    const { below, tied } = this.midrank(value, epsilon);
    return (below + tied / 2) / this.#count;
  }

  #prefix(end: number): number {
    let sum = 0;
    for (let i = end; i > 0; i -= i & -i) sum += this.#tree[i]!;
    return sum;
  }
}
