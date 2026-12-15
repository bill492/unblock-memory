/**
 * A growing multiset over a value domain known up front, with logarithmic insertion and midrank lookups (a Fenwick tree
 * over the distinct domain values) plus an exact count and a compensated running sum for the mean. Replaces one SQL
 * aggregate per row (`count(*)`, `avg(x)`, `sum(x<v-eps)`, `sum(abs(x-v)<=eps)`) over a time-ordered history.
 */
export declare class RunningRank {
    #private;
    constructor(domain: Iterable<number>);
    get count(): number;
    /** Mean of the added values (Kahan-Babuska-Neumaier summation, as SQLite's `avg`), or null when empty. */
    get mean(): number | null;
    add(value: number): void;
    reset(): void;
    /**
     * Counts with the exact floating-point predicates of `sum(x < value - epsilon)` and `sum(abs(x - value) <= epsilon)`.
     * Both sets are contiguous in sorted order because subtraction and rounding are monotone.
     */
    midrank(value: number, epsilon: number): {
        below: number;
        tied: number;
    };
    /** Midrank share of added values at or below `value`, or null when empty. */
    percentile(value: number, epsilon: number): number | null;
}
