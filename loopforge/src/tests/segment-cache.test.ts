/** v4.1.7 — the bounded, fingerprinted segment cache is a discardable
 *  derivation: eviction and fingerprint mismatch only cost a re-read. */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SegmentCache, sameFingerprint, type SegmentFingerprint } from "../segment-cache.js";
import type { HistorySegment } from "../history-segment.js";

function fingerprint(overrides: Partial<SegmentFingerprint> = {}): SegmentFingerprint {
  return {
    dev: 1n,
    ino: 2n,
    size: 10n,
    mtimeNs: 100n,
    ctimeNs: 200n,
    ...overrides,
  };
}

function segment(): HistorySegment {
  return {
    format: 1,
    kind: "rounds",
    loopId: "cache",
    index: 0,
    documents: [],
  };
}

describe("segment cache", () => {
  it("returns a hit only while every fingerprint field matches", () => {
    const cache = new SegmentCache(1024);
    const print = fingerprint();
    cache.set("k", { segment: segment(), hash: "h", fingerprint: print, bytes: 100 });
    assert.ok(cache.get("k", { ...print }));
    for (const field of ["dev", "ino", "size", "mtimeNs", "ctimeNs"] as const) {
      const changed = fingerprint({ [field]: (print[field] as bigint) + 1n });
      assert.equal(sameFingerprint(print, changed), false, `${field} is compared`);
      assert.equal(cache.get("k", changed), null, `${field} mismatch is a miss`);
    }
  });

  it("evicts least-recently-used entries under the byte budget", () => {
    const cache = new SegmentCache(250);
    cache.set("a", { segment: segment(), hash: "a", fingerprint: fingerprint(), bytes: 100 });
    cache.set("b", { segment: segment(), hash: "b", fingerprint: fingerprint(), bytes: 100 });
    assert.ok(cache.get("a", fingerprint()), "touch a so b becomes oldest");
    cache.set("c", { segment: segment(), hash: "c", fingerprint: fingerprint(), bytes: 100 });
    assert.equal(cache.get("b", fingerprint()), null, "b was evicted");
    assert.ok(cache.get("a", fingerprint()));
    assert.ok(cache.get("c", fingerprint()));
    assert.equal(cache.bytes, 200);
  });

  it("never caches an object larger than the whole budget", () => {
    const cache = new SegmentCache(100);
    cache.set("big", { segment: segment(), hash: "big", fingerprint: fingerprint(), bytes: 101 });
    assert.equal(cache.size, 0);
  });

  it("drops one loop's entries by key prefix and clears completely", () => {
    const cache = new SegmentCache(1024);
    cache.set("root|a|rounds|0|h", { segment: segment(), hash: "h", fingerprint: fingerprint(), bytes: 10 });
    cache.set("root|b|rounds|0|h", { segment: segment(), hash: "h", fingerprint: fingerprint(), bytes: 10 });
    cache.deleteByPrefix("root|a|");
    assert.equal(cache.get("root|a|rounds|0|h", fingerprint()), null);
    assert.ok(cache.get("root|b|rounds|0|h", fingerprint()));
    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(cache.bytes, 0);
  });
});
