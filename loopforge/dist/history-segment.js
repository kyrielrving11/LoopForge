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
import { createHash } from "node:crypto";
import { StorageCorruptionError } from "./errors.js";
import { decodeGovernanceEntry } from "./governance-events.js";
import { GOVERNANCE_EVENT_SCHEMA_VERSION, } from "./protocol.js";
import { isRecord } from "./token-utils.js";
import { transactionIdentityIssue } from "./transaction-identity.js";
export const HISTORY_SEGMENT_FORMAT = 1;
/** Rounds (and governance events) per physical segment. */
export const SEGMENT_DOCUMENT_COUNT = 64;
export function segmentIndexForRound(round) {
    return Math.floor((round - 1) / SEGMENT_DOCUMENT_COUNT);
}
export function segmentIndexForEventSequence(sequence) {
    return Math.floor((sequence - 1) / SEGMENT_DOCUMENT_COUNT);
}
/** The first document number (round or event sequence) a segment covers. */
export function segmentFirstNumber(index) {
    return index * SEGMENT_DOCUMENT_COUNT + 1;
}
export function serializeSegment(segment) {
    return Buffer.from(JSON.stringify(segment), "utf8");
}
export function segmentHash(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}
function corrupt(message) {
    throw new StorageCorruptionError("invalid_format", message);
}
function assertSegmentEnvelope(raw, kind, expected) {
    if (!isRecord(raw))
        corrupt(`${kind} segment ${expected.index} is not an object`);
    for (const key of Object.keys(raw)) {
        if (key !== "format" && key !== "kind" && key !== "loopId" &&
            key !== "index" && key !== "documents") {
            corrupt(`${kind} segment ${expected.index} has an unknown field "${key}"`);
        }
    }
    if (raw.format !== HISTORY_SEGMENT_FORMAT) {
        corrupt(`${kind} segment ${expected.index} has an unsupported format`);
    }
    if (raw.kind !== kind) {
        corrupt(`${kind} segment ${expected.index} has kind ${String(raw.kind)}`);
    }
    if (raw.loopId !== expected.loopId) {
        corrupt(`${kind} segment ${expected.index} belongs to another loop`);
    }
    if (raw.index !== expected.index) {
        corrupt(`${kind} segment ${expected.index} carries index ${String(raw.index)}`);
    }
    if (!Array.isArray(raw.documents)) {
        corrupt(`${kind} segment ${expected.index} has no document array`);
    }
    const documents = raw.documents;
    if (documents.length === 0 ||
        (!expected.isLast && documents.length !== SEGMENT_DOCUMENT_COUNT) ||
        documents.length > SEGMENT_DOCUMENT_COUNT) {
        corrupt(`${kind} segment ${expected.index} has ${documents.length} document(s); ` +
            `${expected.isLast ? "a last segment needs 1..64" : "a non-last segment needs 64"}`);
    }
    return { documents };
}
/** Validate one round document exactly as the 4.1.6 `readRound` did. */
export function validateRoundHistoryDocument(raw, expectedRound, loopId) {
    const where = `Loop ${loopId}: round ${expectedRound}`;
    if (!isRecord(raw))
        corrupt(`${where} document is not an object`);
    for (const key of Object.keys(raw)) {
        if (key !== "round" && key !== "feedback" && key !== "events") {
            corrupt(`${where} document has an unknown field "${key}"`);
        }
    }
    if (raw.round !== expectedRound) {
        corrupt(`${where} document carries round ${String(raw.round)}`);
    }
    if (!Array.isArray(raw.events) || !raw.events.every(isRecord)) {
        corrupt(`${where} document has an invalid events shape`);
    }
    if (raw.feedback !== undefined && !isRecord(raw.feedback)) {
        corrupt(`${where} document has an invalid feedback shape`);
    }
    const events = raw.events;
    const feedback = raw.feedback;
    if (feedback && (feedback.task_type !== "feedback" ||
        feedback.task_id !== `loop:${loopId}:r${expectedRound}:feedback` ||
        feedback.loop_id !== loopId)) {
        corrupt(`${where} feedback slot has an unexpected identity`);
    }
    for (const entry of [feedback, ...events]) {
        if (!entry)
            continue;
        const taskId = String(entry.task_id ?? "");
        const committedTransaction = entry.task_type === "feedback" ||
            entry.task_type === "rollback_directive" ||
            taskId === `loop:${loopId}:r${expectedRound}:feedback` ||
            taskId.startsWith(`loop:${loopId}:r${expectedRound}:rollback:`);
        if (committedTransaction && !isRecord(entry.loop_lineage?.round_transaction)) {
            corrupt(`${where} has a committed entry without a transaction envelope`);
        }
        if (!isRecord(entry.loop_lineage?.round_transaction))
            continue;
        const issue = transactionIdentityIssue(entry, {
            loopId,
            round: expectedRound,
        });
        if (issue) {
            corrupt(`${where} contains an invalid transaction identity: ${issue}`);
        }
    }
    return {
        round: expectedRound,
        ...(feedback ? { feedback } : {}),
        events,
    };
}
export function parseRoundHistorySegment(raw, expected) {
    const { documents } = assertSegmentEnvelope(raw, "rounds", expected);
    const first = segmentFirstNumber(expected.index);
    const parsed = documents.map((document, position) => validateRoundHistoryDocument(document, first + position, expected.loopId));
    return {
        format: HISTORY_SEGMENT_FORMAT,
        kind: "rounds",
        loopId: expected.loopId,
        index: expected.index,
        documents: parsed,
    };
}
/** Decode one governance document at its positional event sequence.
 *
 *  - unknown wrapper/event schema → `unavailable` (the projection goes
 *    incomplete, never silently empty);
 *  - malformed current-schema document or a wrong identity/sequence → a
 *    `storage_corruption` hard stop.
 */
export function decodeGovernanceHistoryDocument(document, expectedSequence, loopId) {
    const where = `Loop ${loopId}: governance event ${expectedSequence}`;
    if (document.loopId !== loopId)
        corrupt(`${where} belongs to another loop`);
    if (document.schemaVersion !== GOVERNANCE_EVENT_SCHEMA_VERSION) {
        const event = isRecord(document.event) ? document.event : null;
        const eventId = typeof event?.eventId === "string" && event.eventId.length > 0
            ? event.eventId
            : `event-${expectedSequence}`;
        return {
            status: "unavailable",
            eventId,
            schemaVersion: document.schemaVersion,
        };
    }
    if (!isRecord(document.event)) {
        corrupt(`${where} has a malformed event payload`);
    }
    const decoded = decodeGovernanceEntry({
        task_id: `loop:${loopId}:governance:${String(document.event.eventId ?? "")}`,
        task_type: "governance_event",
        loop_id: loopId,
        governance_event: document.event,
    });
    if (!decoded)
        corrupt(`${where} is not a governance document`);
    if (decoded.status === "unavailable") {
        return {
            status: "unavailable",
            eventId: decoded.eventId,
            schemaVersion: decoded.schemaVersion,
        };
    }
    if (decoded.status === "invalid") {
        corrupt(`${where}: ${decoded.detail}`);
    }
    const event = decoded.event;
    if (event.loopId !== loopId ||
        event.eventSequence !== expectedSequence ||
        event.eventId !== document.event.eventId) {
        corrupt(`${where} has an invalid identity or sequence`);
    }
    return {
        status: "ok",
        document: {
            schemaVersion: document.schemaVersion,
            loopId,
            event,
        },
    };
}
export function parseGovernanceHistorySegment(raw, expected) {
    const { documents } = assertSegmentEnvelope(raw, "governance", expected);
    const first = segmentFirstNumber(expected.index);
    const parsed = documents.map((document, position) => {
        const where = `Loop ${expected.loopId}: governance segment ${expected.index} ` +
            `document ${position + 1}`;
        if (!isRecord(document))
            corrupt(`${where} is not an object`);
        for (const key of Object.keys(document)) {
            if (key !== "schemaVersion" && key !== "loopId" && key !== "event") {
                corrupt(`${where} has an unknown field "${key}"`);
            }
        }
        if (document.loopId !== expected.loopId) {
            corrupt(`${where} belongs to another loop`);
        }
        if (!isRecord(document.event)) {
            corrupt(`${where} has a malformed event payload`);
        }
        // Decode eagerly so a malformed current-schema document fails the read.
        const outcome = decodeGovernanceHistoryDocument({
            schemaVersion: typeof document.schemaVersion === "number"
                ? document.schemaVersion
                : -1,
            loopId: expected.loopId,
            event: document.event,
        }, first + position, expected.loopId);
        if (outcome.status === "ok") {
            return {
                schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
                loopId: expected.loopId,
                event: outcome.document.event,
            };
        }
        return {
            schemaVersion: outcome.schemaVersion,
            loopId: expected.loopId,
            event: document.event,
        };
    });
    return {
        format: HISTORY_SEGMENT_FORMAT,
        kind: "governance",
        loopId: expected.loopId,
        index: expected.index,
        documents: parsed,
    };
}
const HASH_PATTERN = /^[0-9a-f]{64}$/;
export function hashesValid(values) {
    return Array.isArray(values) &&
        values.every((value) => typeof value === "string" && HASH_PATTERN.test(value)) &&
        new Set(values).size === values.length;
}
export function validateLoopDirectory(raw, loopId) {
    if (!isRecord(raw)) {
        throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: metadata.json is not an object`, loopId);
    }
    for (const key of Object.keys(raw)) {
        if (key !== "schemaVersion" && key !== "loopId" && key !== "revision" &&
            key !== "rounds" && key !== "governance") {
            throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: metadata.json has an unknown field "${key}"`, loopId);
        }
    }
    if (raw.schemaVersion !== 2) {
        throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: metadata.json does not declare store schema 2`, loopId);
    }
    if (raw.loopId !== loopId) {
        throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: metadata.json loop identity does not match its directory`, loopId);
    }
    if (!Number.isInteger(raw.revision) || raw.revision < 0) {
        throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: metadata.json has an invalid revision`, loopId);
    }
    if (!hashesValid(raw.rounds) || !hashesValid(raw.governance)) {
        throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: metadata.json segment references are invalid`, loopId);
    }
    return {
        schemaVersion: 2,
        loopId,
        revision: raw.revision,
        rounds: [...raw.rounds],
        governance: [...raw.governance],
    };
}
/** Deep-freeze a parsed segment (and its documents) so a cached object can
 *  never be mutated by a consumer. */
export function freezeHistoryDocument(segment) {
    const deepFreeze = (value) => {
        if (Array.isArray(value)) {
            for (const item of value)
                deepFreeze(item);
            Object.freeze(value);
            return;
        }
        if (recordLike(value)) {
            for (const item of Object.values(value))
                deepFreeze(item);
            Object.freeze(value);
        }
    };
    deepFreeze(segment);
    return segment;
}
function recordLike(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
//# sourceMappingURL=history-segment.js.map