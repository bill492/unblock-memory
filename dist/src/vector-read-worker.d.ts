import type { SearchResult, VectorScanOptions } from "@unblocklabs/qmd";
type ScanOptions = VectorScanOptions & {
    limit: number;
    signal?: AbortSignal;
};
export declare function scanVectorInWorker(dbPath: string, { signal, trace, ...options }: ScanOptions): Promise<SearchResult[]>;
/**
 * Runs `fn` with no reader open on `dbPath` (e.g. while purge truncates the WAL). A reader that was live before the
 * fence is replaced afterwards by a warm, unref'd one, so the next turn does not pay a cold worker spawn.
 */
export declare function withVectorReadFence<T>(dbPath: string, fn: () => Promise<T>): Promise<T>;
export declare function closeVectorReadWorker(dbPath: string): Promise<void>;
export {};
