/** v4.1.7 — bounded in-process cache of verified history segments.
 *
 *  The cache is a discardable derivation: deleting any entry (or the whole
 *  cache) only costs a re-read. Every lookup verifies the file fingerprint
 *  (device, inode, size, mtimeNs, ctimeNs) captured when the bytes were
 *  read; a mismatch is a miss, never a stale hit. The budget counts serialized
 *  segment bytes only and never influences a projection's content.
 */
import type { HistorySegment } from "./history-segment.js";
export interface SegmentFingerprint {
    dev: bigint;
    ino: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
}
export interface CachedSegment {
    readonly segment: HistorySegment;
    readonly hash: string;
    readonly fingerprint: SegmentFingerprint;
    /** Serialized byte size, the only budget unit. */
    readonly bytes: number;
}
export declare function sameFingerprint(left: SegmentFingerprint, right: SegmentFingerprint): boolean;
export declare const DEFAULT_SEGMENT_CACHE_BUDGET_BYTES: number;
export declare class SegmentCache {
    private readonly budgetBytes;
    /** Map insertion order is the LRU order: oldest first. */
    private readonly entries;
    private usedBytes;
    constructor(budgetBytes?: number);
    get size(): number;
    get bytes(): number;
    /** Return a cached segment only when the current file fingerprint equals the
     *  one captured at read time. A hit re-orders the LRU. */
    get(key: string, fingerprint: SegmentFingerprint): CachedSegment | null;
    set(key: string, entry: CachedSegment): void;
    delete(key: string): void;
    deleteByPrefix(prefix: string): void;
    clear(): void;
}
//# sourceMappingURL=segment-cache.d.ts.map