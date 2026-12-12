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

export function sameFingerprint(
  left: SegmentFingerprint,
  right: SegmentFingerprint,
): boolean {
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs;
}

export const DEFAULT_SEGMENT_CACHE_BUDGET_BYTES = 256 * 1024 * 1024;

export class SegmentCache {
  /** Map insertion order is the LRU order: oldest first. */
  private readonly entries = new Map<string, CachedSegment>();
  private usedBytes = 0;

  constructor(
    private readonly budgetBytes: number = DEFAULT_SEGMENT_CACHE_BUDGET_BYTES,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.usedBytes;
  }

  /** Return a cached segment only when the current file fingerprint equals the
   *  one captured at read time. A hit re-orders the LRU. */
  get(key: string, fingerprint: SegmentFingerprint): CachedSegment | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (!sameFingerprint(entry.fingerprint, fingerprint)) {
      this.delete(key);
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key: string, entry: CachedSegment): void {
    this.delete(key);
    // An object larger than the whole budget is never cached: evicting the
    // entire working set to hold it would only hurt the next read.
    if (entry.bytes > this.budgetBytes) return;
    while (this.usedBytes + entry.bytes > this.budgetBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value);
    }
    this.entries.set(key, entry);
    this.usedBytes += entry.bytes;
  }

  delete(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.usedBytes -= entry.bytes;
  }

  deleteByPrefix(prefix: string): void {
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
    this.usedBytes = 0;
  }
}
