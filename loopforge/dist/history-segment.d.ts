/** v4.1.7 — immutable, content-addressed history segments.
 *
 *  The authoritative history is split into fixed 64-entry physical segments:
 *  rounds cover logical rounds [64k+1, 64k+64], governance covers event
 *  sequences [64k+1, 64k+64]. A segment is serialized as compact JSON, named
 *  by the SHA-256 of exactly those bytes, and published once. The directory
 *  (`metadata.json`) is the only thing that says which segments are current.
 *
 *  This module is pure: it validates structure and decodes governance
 *  documents. Physical I/O, locking and the publish protocol live in
 *  `loop-store.ts`.
 */
import type { VaultEntry } from "./loop-store.js";
import type { LoopGovernanceDocument } from "./governance-events.js";
export declare const HISTORY_SEGMENT_FORMAT: 1;
/** Rounds (and governance events) per physical segment. */
export declare const SEGMENT_DOCUMENT_COUNT = 64;
export interface RoundHistoryDocument {
    round: number;
    feedback?: VaultEntry;
    events: VaultEntry[];
}
export interface RoundHistorySegment {
    format: typeof HISTORY_SEGMENT_FORMAT;
    kind: "rounds";
    loopId: string;
    index: number;
    documents: RoundHistoryDocument[];
}
export interface GovernanceHistoryDocument {
    /** The persisted wrapper schema version. A non-number is normalized to -1
     *  so the unavailable report can name it honestly. */
    schemaVersion: number;
    loopId: string;
    event: unknown;
}
export interface GovernanceHistorySegment {
    format: typeof HISTORY_SEGMENT_FORMAT;
    kind: "governance";
    loopId: string;
    index: number;
    documents: GovernanceHistoryDocument[];
}
export type HistorySegment = RoundHistorySegment | GovernanceHistorySegment;
export declare function segmentIndexForRound(round: number): number;
export declare function segmentIndexForEventSequence(sequence: number): number;
/** The first document number (round or event sequence) a segment covers. */
export declare function segmentFirstNumber(index: number): number;
export declare function serializeSegment(segment: HistorySegment): Buffer;
export declare function segmentHash(bytes: Uint8Array): string;
interface SegmentExpectation {
    loopId: string;
    index: number;
    /** True for the last segment the directory references. Every other
     *  segment must carry exactly 64 documents. */
    isLast: boolean;
}
/** Validate one round document exactly as the 4.1.6 `readRound` did. */
export declare function validateRoundHistoryDocument(raw: unknown, expectedRound: number, loopId: string): RoundHistoryDocument;
export declare function parseRoundHistorySegment(raw: unknown, expected: SegmentExpectation): RoundHistorySegment;
export type GovernanceDocumentOutcome = {
    status: "ok";
    document: LoopGovernanceDocument;
} | {
    status: "unavailable";
    eventId: string;
    schemaVersion: number;
};
/** Decode one governance document at its positional event sequence.
 *
 *  - unknown wrapper/event schema → `unavailable` (the projection goes
 *    incomplete, never silently empty);
 *  - malformed current-schema document or a wrong identity/sequence → a
 *    `storage_corruption` hard stop.
 */
export declare function decodeGovernanceHistoryDocument(document: GovernanceHistoryDocument, expectedSequence: number, loopId: string): GovernanceDocumentOutcome;
export declare function parseGovernanceHistorySegment(raw: unknown, expected: SegmentExpectation): GovernanceHistorySegment;
/** The directory document that names the current segments. It holds no
 *  progress, branch, objective, memory, success or evidence projection: it
 *  only locates authoritative documents. */
export interface LoopDirectoryDocument {
    schemaVersion: 2;
    loopId: string;
    revision: number;
    rounds: string[];
    governance: string[];
}
export declare function hashesValid(values: unknown): values is string[];
export declare function validateLoopDirectory(raw: unknown, loopId: string): LoopDirectoryDocument;
/** Deep-freeze a parsed segment (and its documents) so a cached object can
 *  never be mutated by a consumer. */
export declare function freezeHistoryDocument<T extends HistorySegment | VaultEntry>(segment: T): T;
export {};
//# sourceMappingURL=history-segment.d.ts.map