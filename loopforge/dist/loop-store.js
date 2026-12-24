/** Typed per-loop persistence — Loop Store schema 3.
 *
 * Layout:
 *   .loopforge/loops/<sha256(loopId)>/metadata.json      directory (only locator)
 *   .loopforge/loops/<sha256(loopId)>/session.json
 *   .loopforge/loops/<sha256(loopId)>/history/rounds/<sha256>.json
 *   .loopforge/loops/<sha256(loopId)>/history/governance/<sha256>.json
 *   .loopforge/loops/<sha256(loopId)>/{boundaries,checkpoints,indexes,objects}/
 *
 * History is split into immutable, content-addressed 64-document segments.
 * `metadata.json` names the current segments and is the one publication point;
 * a segment file that the directory does not reference is an uncommitted
 * orphan, never history. Markdown state files are derived views; these JSON
 * documents are the only durable transaction truth.
 */
import { atomicWriteFile, syncDirectory } from "./durable-file.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { GOVERNANCE_EVENT_SCHEMA_VERSION } from "./protocol.js";
import { FileWorkspaceBoundaryStore, } from "./workspace-boundary.js";
import { parseRoundTransactionSnapshot } from "./round-transaction.js";
import { validateLoopId } from "./policy.js";
import { isRecord } from "./token-utils.js";
import { transactionIdentityIssue } from "./transaction-identity.js";
import { assertLeaseFence } from "./lease.js";
import { LegacyStoreError, StorageCorruptionError, } from "./errors.js";
import { deriveGovernanceEventId, governancePayloadHash, } from "./governance-events.js";
import { HISTORY_SEGMENT_FORMAT, SEGMENT_DOCUMENT_COUNT, decodeGovernanceHistoryDocument, freezeHistoryDocument, parseGovernanceHistorySegment, parseRoundHistorySegment, segmentFirstNumber, segmentHash, segmentIndexForEventSequence, segmentIndexForRound, serializeSegment, validateLoopDirectory, } from "./history-segment.js";
import { SegmentCache, sameFingerprint, } from "./segment-cache.js";
export { LegacyStoreError, StorageCorruptionError } from "./errors.js";
// ── Store lock timing ──────────────────────────────────────────────────────
//
const LOCK_WAIT_MS = 1_500;
/** Sleep between attempts (see the file's `sleepSync`). Without it the loop
 *  is a CPU spin. */
const LOCK_RETRY_SLEEP_MS = 25;
/** The largest segment the read cache will hold. A larger object is read and
 *  verified on every access. */
const MAX_CACHED_SEGMENT_BYTES = 64 * 1024 * 1024;
export const LOOP_STORE_SCHEMA_VERSION = 3;
/** v2.12: Zero-dependency synchronous sleep (Atomics.wait on a shared slot). */
function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
/** Only detached, validated, deeply frozen documents qualify for decode reuse. */
const verifiedHistoryEntries = new WeakSet();
/** Own the exact durable JSON value at the commit boundary. A store that
 *  retains references must not let later mutations of the session, snapshot
 *  or caller's evaluation alter a committed transaction. Deserialized entries
 *  still need independent validation by the reader. */
export function committedEntryCopy(entry, loopId, round) {
    const copy = JSON.parse(JSON.stringify(entry));
    const issue = transactionIdentityIssue(copy, { loopId, round });
    if (issue)
        throw new Error(`Invalid serialized transaction: ${issue}`);
    freezeHistoryDocument(copy);
    verifiedHistoryEntries.add(copy);
    return copy;
}
export function isVerifiedHistoryEntry(value) {
    return typeof value === "object" && value !== null &&
        verifiedHistoryEntries.has(value);
}
/** v4.1.0: a loop-scoped boundary object store over any LoopStore. */
export function boundaryStoreFor(store, loopId) {
    return {
        put: (object) => store.putBoundary(loopId, object),
        read: (hash) => store.readBoundary(loopId, hash),
    };
}
/** v4.1.0: a loop-scoped read-only resolver for committed-history views. */
export function boundaryResolverFor(store, loopId) {
    return {
        read: (hash) => store.readBoundary(loopId, hash),
    };
}
function loopIdFromEntry(entry) {
    if (typeof entry.loop_id === "string" && entry.loop_id)
        return entry.loop_id;
    const taskId = String(entry.task_id ?? "");
    if (!taskId.startsWith("loop:"))
        return null;
    const session = taskId.match(/^loop:(.+):session$/);
    if (session)
        return session[1];
    const round = taskId.match(/^loop:(.+):r\d+(?::.+)?$/);
    return round?.[1] ?? null;
}
function roundFromEntry(entry) {
    const data = entry.loop_lineage;
    if (data && typeof data.round === "number" && Number.isInteger(data.round)) {
        return data.round;
    }
    const match = String(entry.task_id ?? "").match(/:r(\d+)(?::|$)/);
    return match ? Number(match[1]) : null;
}
function statFingerprint(path) {
    try {
        const stat = statSync(path, { bigint: true });
        return {
            dev: stat.dev,
            ino: stat.ino,
            size: stat.size,
            mtimeNs: stat.mtimeNs,
            ctimeNs: stat.ctimeNs,
        };
    }
    catch (error) {
        if (error.code === "ENOENT")
            return null;
        throw error;
    }
}
function cloneRoundDocument(document) {
    return {
        round: document.round,
        ...(document.feedback ? { feedback: document.feedback } : {}),
        events: [...document.events],
    };
}
export class FileLoopStore {
    root;
    lockDepth = 0;
    // One validated read window per store. A repeated poll can stat the same
    // root without reopening it while another process is trying to replace it.
    // Writes, reconciliation and explicit verification always read the bytes.
    lastStableDirectory;
    /** Path-based stores share the immutable object directory; caching the
     *  instance is a convenience, never a correctness requirement. */
    boundaryStores = new Map();
    /** Discardable read acceleration. Every entry is re-fingerprinted before
     *  use; a miss only costs a read. */
    segmentCache = new SegmentCache();
    /** Loops whose next read must fully validate every referenced segment. */
    needsVerification = new Set();
    /** One orphan sweep per loop per process, on the first successful publish. */
    sweptLoops = new Set();
    /** Stable flat governance entries per validated segment, so repeated reads
     *  return identical objects (phase 2's decode memory keys on identity). */
    governanceEntries = new WeakMap();
    constructor(root = ".loopforge") {
        this.root = resolve(root);
    }
    putBoundary(loopId, object) {
        validateLoopId(loopId);
        return this.boundaryStore(loopId).put(object);
    }
    readBoundary(loopId, hash) {
        validateLoopId(loopId);
        return this.boundaryStore(loopId).read(hash);
    }
    boundaryStore(loopId) {
        const dir = this.loopDir(loopId);
        let store = this.boundaryStores.get(dir);
        if (!store) {
            store = new FileWorkspaceBoundaryStore(dir);
            this.boundaryStores.set(dir, store);
        }
        return store;
    }
    withLock(fn) {
        if (this.lockDepth > 0) {
            this.lockDepth++;
            try {
                return fn();
            }
            finally {
                this.lockDepth--;
            }
        }
        mkdirSync(this.root, { recursive: true });
        const lockPath = join(this.root, ".store.lock");
        const ownerPath = join(lockPath, "owner.json");
        const token = randomUUID();
        const deadline = Date.now() + LOCK_WAIT_MS;
        for (;;) {
            try {
                const stage = lockPath + ".new-" + token;
                mkdirSync(stage);
                try {
                    writeFileSync(join(stage, "owner.json"), JSON.stringify({ token, pid: process.pid, createdAt: Date.now() }));
                    if (existsSync(lockPath))
                        throw Object.assign(new Error("Store busy"), { code: "EEXIST" });
                    renameSync(stage, lockPath);
                }
                finally {
                    rmSync(stage, { recursive: true, force: true });
                }
                break;
            }
            catch (error) {
                if (!existsSync(lockPath) && !["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code ?? ""))
                    throw error;
                try {
                    const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
                    if (typeof owner.token === "string" && /^[a-zA-Z0-9-]+$/.test(owner.token) &&
                        Number.isSafeInteger(owner.pid) && owner.pid > 0) {
                        try {
                            process.kill(owner.pid, 0);
                        }
                        catch (failure) {
                            if (failure.code === "ESRCH") {
                                // Keep the nonempty tombstone so another observer of this generation cannot reap its successor.
                                renameSync(lockPath, lockPath + ".reaped-" + owner.token);
                                continue;
                            }
                        }
                    }
                }
                catch { /* Missing or malformed ownership never authorizes removal. */ }
                if (Date.now() >= deadline) {
                    throw new Error(`LoopStore lock timeout (${LOCK_WAIT_MS}ms)`);
                }
                // Without this the loop is a CPU spin; `withLock` is synchronous, so
                // an async sleep is not available and blocking here costs nothing the
                // caller was not already paying.
                sleepSync(LOCK_RETRY_SLEEP_MS);
            }
        }
        this.lockDepth = 1;
        try {
            return fn();
        }
        finally {
            this.lockDepth = 0;
            try {
                const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
                if (owner.token === token) {
                    const released = lockPath + ".released-" + token;
                    // On Windows a contender reading owner.json can temporarily prevent
                    // renaming the directory. Never strand a live owner's generation.
                    for (let attempt = 0;; attempt++) {
                        try {
                            renameSync(lockPath, released);
                            break;
                        }
                        catch (error) {
                            if (attempt >= 20 || !["EACCES", "EBUSY", "EPERM"].includes(error.code ?? ""))
                                throw error;
                            sleepSync(5);
                        }
                    }
                    rmSync(released, { recursive: true });
                }
            }
            catch { /* never delete an unowned lock */ }
        }
    }
    withLease(loopId, token, fn) {
        return this.withLock(() => {
            assertLeaseFence(loopId, this.readSession(loopId)?.entry.loop_lineage, token);
            return fn();
        });
    }
    /** Classify every loop directory independently. A v1 loop is reported as
     *  legacy; a corrupt directory is reported with its own detail; neither can
     *  throw away a readable sibling. */
    listLoops() {
        const loops = join(this.root, "loops");
        if (!existsSync(loops))
            return { loopIds: [], unreadable: [] };
        const loopIds = [];
        const unreadable = [];
        for (const name of readdirSync(loops).sort()) {
            const dir = join(loops, name);
            let stat;
            try {
                stat = statSync(dir);
            }
            catch {
                continue;
            }
            if (!stat.isDirectory())
                continue;
            const verdict = this.classifyLoopDirectory(name, dir);
            if (!verdict)
                continue;
            if (verdict.kind === "readable")
                loopIds.push(verdict.loopId);
            else
                unreadable.push(verdict.loop);
        }
        return { loopIds: loopIds.sort(), unreadable };
    }
    classifyLoopDirectory(directoryName, dir) {
        const corrupt = (loopId, storeVersion, detail) => ({
            kind: "unreadable",
            loop: {
                directory: directoryName,
                loopId,
                reason: "corrupt",
                storeVersion,
                detail,
            },
        });
        const legacy = (loopId, storeVersion) => ({
            kind: "unreadable",
            loop: {
                directory: directoryName,
                loopId,
                reason: "legacy_store",
                storeVersion,
                detail: `the loop directory was written by Loop Store schema ${storeVersion}`,
            },
        });
        const metadataPath = join(dir, "metadata.json");
        if (existsSync(metadataPath)) {
            let raw;
            try {
                raw = JSON.parse(readFileSync(metadataPath, "utf8"));
            }
            catch (error) {
                return corrupt(null, null, `metadata.json is not valid JSON: ${error.message}`);
            }
            if (!isRecord(raw))
                return corrupt(null, null, "metadata.json is not an object");
            const declaredLoopId = typeof raw.loopId === "string" && raw.loopId.length > 0
                ? raw.loopId
                : null;
            const storeVersion = typeof raw.schemaVersion === "number"
                ? raw.schemaVersion
                : null;
            let loopIdValid = declaredLoopId !== null;
            if (declaredLoopId !== null) {
                try {
                    validateLoopId(declaredLoopId);
                }
                catch {
                    loopIdValid = false;
                }
            }
            if (!loopIdValid) {
                return corrupt(null, storeVersion, "metadata.json declares an invalid loopId");
            }
            if (storeVersion === 1 || storeVersion === 2)
                return legacy(declaredLoopId, storeVersion);
            if (storeVersion !== LOOP_STORE_SCHEMA_VERSION) {
                return corrupt(declaredLoopId, storeVersion, "metadata.json does not declare a supported store schema");
            }
            const expectedName = createHash("sha256").update(declaredLoopId).digest("hex");
            if (expectedName !== directoryName) {
                return corrupt(declaredLoopId, storeVersion, "metadata.json loop identity does not match its directory name");
            }
            try {
                validateLoopDirectory(raw, declaredLoopId);
                // A valid root can coexist with a broken session. Diagnose it here
                // so neither bulk startup nor view=all fails on a sibling's JSON.
                this.readSession(declaredLoopId);
            }
            catch (error) {
                if (error instanceof LegacyStoreError)
                    return legacy(declaredLoopId, error.storeVersion);
                return corrupt(declaredLoopId, storeVersion, error instanceof Error ? error.message : String(error));
            }
            return { kind: "readable", loopId: declaredLoopId };
        }
        // No directory document. A current directory is always published before its
        // session, so a session or history tree without one is corruption; a v1
        // session is a pre-2.14 orphan directory.
        const sessionPath = join(dir, "session.json");
        if (existsSync(sessionPath)) {
            let raw;
            try {
                raw = JSON.parse(readFileSync(sessionPath, "utf8"));
            }
            catch (error) {
                return corrupt(null, null, `session.json is not valid JSON: ${error.message}`);
            }
            const storeVersion = isRecord(raw) && typeof raw.schemaVersion === "number"
                ? raw.schemaVersion
                : null;
            const loopId = isRecord(raw) && typeof raw.loopId === "string" && raw.loopId.length > 0
                ? raw.loopId
                : null;
            if (storeVersion === 1 || storeVersion === 2)
                return legacy(loopId, storeVersion);
            return corrupt(loopId, storeVersion, "a session exists without its store directory document");
        }
        if (existsSync(join(dir, "history"))) {
            return corrupt(null, null, "a history tree exists without its store directory document");
        }
        const meaningful = readdirSync(dir).filter((entry) => !entry.startsWith(".tmp.") && !/\.tmp\.[0-9a-f]{8}$/.test(entry));
        if (meaningful.length === 0)
            return null;
        return corrupt(null, null, "the loop directory has no readable directory document");
    }
    readSession(loopId) {
        validateLoopId(loopId);
        const path = join(this.loopDir(loopId), "session.json");
        let value;
        try {
            value = JSON.parse(readFileSync(path, "utf8"));
        }
        catch (error) {
            if (error.code === "ENOENT")
                return null;
            throw new StorageCorruptionError("invalid_json", `Loop ${loopId}: session.json is not valid JSON: ${error.message}`, loopId);
        }
        if (isRecord(value) && (value.schemaVersion === 1 || value.schemaVersion === 2)) {
            throw new LegacyStoreError(loopId, value.schemaVersion, "Unsupported session document.");
        }
        // An existing document with an unexpected shape is structural corruption,
        // never silently treated as "missing" (which would let a later write
        // overwrite it).
        if (!isRecord(value) || value.schemaVersion !== LOOP_STORE_SCHEMA_VERSION ||
            value.loopId !== loopId || !isRecord(value.entry)) {
            throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: session.json has an unexpected document shape`, loopId);
        }
        this.validateSessionEntry(loopId, value.entry);
        return value;
    }
    validateSessionEntry(loopId, entry) {
        if (entry.loop_id !== loopId || entry.task_id !== `loop:${loopId}:session` ||
            entry.task_type !== "session_state") {
            throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: session entry has a different identity`, loopId);
        }
    }
    writeSession(loopId, document) {
        validateLoopId(loopId);
        this.withLock(() => {
            this.readSession(loopId);
            if (document.schemaVersion !== LOOP_STORE_SCHEMA_VERSION || document.loopId !== loopId) {
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: invalid session document identity`, loopId);
            }
            this.validateSessionEntry(loopId, document.entry);
            this.ensureDirectory(loopId);
            this.atomicWrite(join(this.loopDir(loopId), "session.json"), document);
        });
    }
    /** Publish the empty directory document for a NEW loop. A v1 session is a
     *  legacy error; a v2 session without its directory is corruption — neither
     *  is ever converted or repaired in place. */
    ensureDirectory(loopId) {
        const existing = this.readDirectory(loopId);
        if (existing)
            return;
        if (this.readSession(loopId)) {
            throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: a session exists without its store directory document`, loopId);
        }
        this.atomicWrite(this.directoryPath(loopId), {
            schemaVersion: LOOP_STORE_SCHEMA_VERSION,
            loopId,
            revision: 0,
            rounds: [],
            governance: [],
        });
    }
    readRound(loopId, round) {
        validateLoopId(loopId);
        if (!Number.isInteger(round) || round < 1)
            return null;
        return this.withStableDirectory(loopId, directory => this.roundFromDirectory(loopId, round, directory), true);
    }
    roundFromDirectory(loopId, round, directory) {
        const index = segmentIndexForRound(round);
        if (index >= directory.rounds.length)
            return null;
        const segment = this.loadSegment(loopId, "rounds", index, directory.rounds[index], index === directory.rounds.length - 1, this.needsVerification.has(loopId));
        const document = segment.documents.find((item) => item.round === round);
        if (!document)
            return null;
        const feedback = document.feedback;
        const transactionRaw = feedback?.loop_lineage?.round_transaction;
        const transaction = parseRoundTransactionSnapshot(isRecord(transactionRaw) ? transactionRaw.snapshot : undefined, boundaryResolverFor(this, loopId));
        return {
            loopId,
            round,
            ...(feedback ? { feedback } : {}),
            ...(transaction
                ? { transaction, promptArtifact: transaction.promptArtifact }
                : {}),
            events: document.events,
        };
    }
    listRoundDocuments(loopId) {
        validateLoopId(loopId);
        return this.withStableDirectory(loopId, directory => this.roundNumbers(loopId, directory), true) ?? [];
    }
    roundNumbers(loopId, directory) {
        const rounds = [];
        for (let index = 0; index < directory.rounds.length; index++) {
            const segment = this.loadSegment(loopId, "rounds", index, directory.rounds[index], index === directory.rounds.length - 1, this.needsVerification.has(loopId));
            for (const document of segment.documents)
                rounds.push(document.round);
        }
        return rounds;
    }
    listEntries(loopId, opts = {}) {
        validateLoopId(loopId);
        // Session first, then the directory: history can never read as older than
        // the session that observed it.
        const session = this.readSession(loopId);
        const result = session ? [session.entry] : [];
        const verify = opts.verify === true || this.needsVerification.has(loopId);
        const window = this.withStableDirectory(loopId, directory => this.readHistory(loopId, directory, verify), false, verify);
        if (!window) {
            if (session) {
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: a session exists without its store directory document`, loopId);
            }
            return result;
        }
        this.needsVerification.delete(loopId);
        return result.concat(window.roundEntries, window.governanceEntries);
    }
    appendEntry(entry, opts = {}) {
        this.withLock(() => {
            this.assertEntryFenceIfOwned(entry, opts.fence);
            this.writeEntries([entry]);
        });
    }
    appendEntries(entries, opts = {}) {
        return this.withLock(() => {
            for (const entry of entries)
                this.assertEntryFenceIfOwned(entry, opts.fence);
            this.writeEntries(entries);
            return entries.length;
        });
    }
    /** Active loops require every flat append to carry the current fence. The
     *  initial session and offline history seeding have no lease to compare. */
    assertEntryFenceIfOwned(entry, fence) {
        const loopId = loopIdFromEntry(entry);
        if (!loopId) {
            if (fence)
                throw new Error("fenced entry has no loop identity");
            return;
        }
        const session = this.readSession(loopId);
        if (fence || session) {
            assertLeaseFence(loopId, session?.entry.loop_lineage, fence);
        }
    }
    appendGovernanceEvent(document, opts) {
        return this.withLock(() => {
            const loopId = document.loopId;
            validateLoopId(loopId);
            assertLeaseFence(loopId, this.readSession(loopId)?.entry.loop_lineage, opts?.fence);
            if (document.schemaVersion !== GOVERNANCE_EVENT_SCHEMA_VERSION ||
                document.event.loopId !== loopId ||
                document.event.schemaVersion !== GOVERNANCE_EVENT_SCHEMA_VERSION) {
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: governance event document identity is invalid`, loopId);
            }
            const event = document.event;
            if (deriveGovernanceEventId(event) !== event.eventId ||
                governancePayloadHash(event) !== event.payloadHash) {
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: governance event id/payload hash is invalid`, loopId);
            }
            const directory = this.readDirectory(loopId);
            if (!directory && this.readSession(loopId)) {
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: a session exists without its store directory document`, loopId);
            }
            const base = directory?.document ?? {
                schemaVersion: LOOP_STORE_SCHEMA_VERSION,
                loopId,
                revision: 0,
                rounds: [],
                governance: [],
            };
            const existing = this.readAllGovernanceEvents(loopId, base);
            const terminal = existing.find((item) => item.kind === "cancelled");
            if (event.kind === "cancelled" && terminal) {
                return { status: "existing", event: terminal };
            }
            const sameId = existing.find((item) => item.eventId === event.eventId);
            if (sameId) {
                return sameId.payloadHash === event.payloadHash
                    ? { status: "existing", event: sameId }
                    : { status: "conflict", existing: sameId };
            }
            if (event.kind === "enforcement_rejected" && terminal) {
                return { status: "conflict", existing: terminal };
            }
            const sequence = existing.reduce((max, item) => Math.max(max, item.eventSequence), 0) + 1;
            const persisted = { ...event, eventSequence: sequence };
            const index = segmentIndexForEventSequence(sequence);
            if (index > base.governance.length) {
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: governance sequence ${sequence} would skip a segment`, loopId);
            }
            const isNew = index === base.governance.length;
            let segment;
            let replaced = [];
            const newHashes = [...base.governance];
            if (isNew) {
                segment = {
                    format: HISTORY_SEGMENT_FORMAT,
                    kind: "governance",
                    loopId,
                    index,
                    documents: [],
                };
            }
            else {
                const loaded = this.loadSegment(loopId, "governance", index, base.governance[index], index === base.governance.length - 1, false);
                segment = {
                    format: HISTORY_SEGMENT_FORMAT,
                    kind: "governance",
                    loopId,
                    index,
                    documents: loaded.documents.map((item) => ({ ...item })),
                };
                replaced = [{
                        hash: base.governance[index],
                        path: this.segmentPath(loopId, "governance", base.governance[index]),
                    }];
            }
            const position = sequence - segmentFirstNumber(index);
            if (position !== segment.documents.length) {
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: governance sequence ${sequence} does not continue segment ${index}`, loopId);
            }
            segment.documents.push({
                schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
                loopId,
                event: persisted,
            });
            const bytes = serializeSegment(segment);
            const hash = segmentHash(bytes);
            const path = this.segmentPath(loopId, "governance", hash);
            if (!directory)
                this.ensureDirectory(loopId);
            this.publishSegment(loopId, "governance", index, true, hash, path, bytes);
            if (isNew)
                newHashes.push(hash);
            else
                newHashes[index] = hash;
            this.publishDirectory(loopId, {
                ...base,
                revision: base.revision + 1,
                governance: newHashes,
            });
            this.collectGarbage(loopId, replaced);
            return { status: "appended", event: persisted };
        });
    }
    /** Decode every committed governance document for the append path. An
     *  unsupported schema refuses the append (never appends on top of history
     *  this runtime cannot read). */
    readAllGovernanceEvents(loopId, directory) {
        const events = [];
        for (let index = 0; index < directory.governance.length; index++) {
            const segment = this.loadSegment(loopId, "governance", index, directory.governance[index], index === directory.governance.length - 1, false);
            for (const document of segment.documents) {
                if (document.schemaVersion !== GOVERNANCE_EVENT_SCHEMA_VERSION) {
                    throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: a governance segment contains an unsupported schema`, loopId);
                }
                events.push(document.event);
            }
        }
        return events.sort((left, right) => left.eventSequence - right.eventSequence);
    }
    /** Merge one append batch per loop and publish it in one directory
     *  revision. All copying happens before any mutation: cached segment
     *  objects are frozen and shared. */
    writeEntries(entries) {
        const sessionEntries = [];
        const roundsByLoop = new Map();
        const order = [];
        for (const entry of entries) {
            const loopId = loopIdFromEntry(entry);
            if (!loopId)
                throw new Error("LoopStore only accepts loop-scoped entries");
            validateLoopId(loopId);
            if (entry.task_type === "session_state" ||
                entry.task_id === `loop:${loopId}:session`) {
                this.validateSessionEntry(loopId, entry);
                sessionEntries.push({ loopId, entry });
                continue;
            }
            let list = roundsByLoop.get(loopId);
            if (!list) {
                list = [];
                roundsByLoop.set(loopId, list);
                order.push(loopId);
            }
            list.push(entry);
        }
        for (const { loopId, entry } of sessionEntries) {
            this.ensureDirectory(loopId);
            this.atomicWrite(join(this.loopDir(loopId), "session.json"), {
                schemaVersion: LOOP_STORE_SCHEMA_VERSION,
                loopId,
                updatedAt: new Date().toISOString(),
                entry,
            });
        }
        for (const loopId of order) {
            this.commitRoundEntries(loopId, roundsByLoop.get(loopId));
        }
    }
    commitRoundEntries(loopId, incoming) {
        const loaded = this.readDirectory(loopId);
        if (!loaded && this.readSession(loopId)) {
            throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: a session exists without its store directory document`, loopId);
        }
        const base = loaded?.document ?? {
            schemaVersion: LOOP_STORE_SCHEMA_VERSION,
            loopId,
            revision: 0,
            rounds: [],
            governance: [],
        };
        const affected = new Map();
        // Segments created earlier in THIS batch count toward the continuation
        // limit, or a 65th round arriving after a 1st round in the same call would
        // read as a skipped segment.
        let segmentCount = base.rounds.length;
        const loadPrevious = (index) => {
            const pending = affected.get(index);
            if (pending)
                return pending;
            if (index >= base.rounds.length)
                return null;
            return this.loadSegment(loopId, "rounds", index, base.rounds[index], index === base.rounds.length - 1, false);
        };
        const ensureSegment = (index) => {
            const existing = affected.get(index);
            if (existing)
                return existing;
            if (index < base.rounds.length) {
                const segment = this.loadSegment(loopId, "rounds", index, base.rounds[index], index === base.rounds.length - 1, false);
                const copy = {
                    format: HISTORY_SEGMENT_FORMAT,
                    kind: "rounds",
                    loopId,
                    index,
                    documents: segment.documents.map(cloneRoundDocument),
                };
                affected.set(index, copy);
                return copy;
            }
            if (index !== segmentCount) {
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: cannot create round segment ${index} before ${segmentCount}`, loopId);
            }
            if (index > 0) {
                // A new segment is a continuation: the earlier segment is complete.
                const previous = loadPrevious(index - 1);
                if (!previous || previous.documents.length !== SEGMENT_DOCUMENT_COUNT) {
                    throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: cannot start round segment ${index} while segment ` +
                        `${index - 1} holds ${previous?.documents.length ?? 0} document(s)`, loopId);
                }
            }
            const segment = {
                format: HISTORY_SEGMENT_FORMAT,
                kind: "rounds",
                loopId,
                index,
                documents: [],
            };
            affected.set(index, segment);
            segmentCount++;
            return segment;
        };
        for (const entry of incoming) {
            const round = roundFromEntry(entry);
            if (!round || !Number.isInteger(round) || round < 1) {
                throw new Error(`Loop entry has no round: ${entry.task_id ?? "unknown"}`);
            }
            const index = segmentIndexForRound(round);
            if (index > segmentCount) {
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: cannot write round ${round}; round segment ${index} would be skipped`, loopId);
            }
            this.mergeRoundEntry(loopId, round, ensureSegment(index), entry);
        }
        // Offline seeding also establishes the empty root before linking any
        // segment. A missing directory can never turn history into a new loop.
        if (!loaded)
            this.ensureDirectory(loopId);
        const newHashes = [...base.rounds];
        const replaced = [];
        let changed = false;
        for (const [index, segment] of [...affected.entries()].sort((a, b) => a[0] - b[0])) {
            const bytes = serializeSegment(segment);
            const hash = segmentHash(bytes);
            if (newHashes[index] === hash)
                continue;
            const path = this.segmentPath(loopId, "rounds", hash);
            this.publishSegment(loopId, "rounds", index, index === segmentCount - 1, hash, path, bytes);
            if (index < newHashes.length) {
                replaced.push({
                    hash: newHashes[index],
                    path: this.segmentPath(loopId, "rounds", newHashes[index]),
                });
                newHashes[index] = hash;
            }
            else {
                newHashes.push(hash);
            }
            changed = true;
        }
        if (!changed)
            return;
        this.publishDirectory(loopId, {
            ...base,
            revision: base.revision + 1,
            rounds: newHashes,
        });
        this.collectGarbage(loopId, replaced);
    }
    /** The 4.1.6 `writeEntry` merge rules, applied to an explicit copy. */
    mergeRoundEntry(loopId, round, segment, entry) {
        const incomingTransaction = entry.loop_lineage?.round_transaction;
        if (incomingTransaction !== undefined &&
            (!isRecord(incomingTransaction) ||
                parseRoundTransactionSnapshot(incomingTransaction.snapshot) === null)) {
            throw new StorageCorruptionError("invalid_format", "LoopStore refuses an unreadable round transaction; only a complete committed snapshot may be written", loopId);
        }
        const taskId = String(entry.task_id ?? "");
        const committedTransaction = entry.task_type === "feedback" ||
            entry.task_type === "rollback_directive" ||
            taskId === `loop:${loopId}:r${round}:feedback` ||
            taskId.startsWith(`loop:${loopId}:r${round}:rollback:`);
        if (committedTransaction && !isRecord(incomingTransaction)) {
            throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: committed round entry has no transaction envelope`, loopId);
        }
        if (isRecord(incomingTransaction)) {
            const issue = transactionIdentityIssue(entry, { loopId, round });
            if (issue) {
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: round ${round} transaction identity is invalid: ${issue}`, loopId);
            }
        }
        if (entry.task_type === "loop_lineage" ||
            taskId === `loop:${loopId}:r${round}`) {
            throw new Error("LoopStore no longer accepts compile-lineage entries; a round is written only by its committed :feedback transaction");
        }
        const last = segment.documents[segment.documents.length - 1];
        let document;
        if (!last) {
            if (round !== segmentFirstNumber(segment.index)) {
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: round ${round} would leave a hole at the start of its segment`, loopId);
            }
            document = { round, events: [] };
            segment.documents.push(document);
        }
        else if (round > last.round) {
            if (round !== last.round + 1) {
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: cannot write round ${round}; round ${last.round + 1} is missing`, loopId);
            }
            document = { round, events: [] };
            segment.documents.push(document);
        }
        else {
            const found = segment.documents.find((item) => item.round === round);
            if (!found) {
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: round ${round} is not part of its segment`, loopId);
            }
            document = found;
        }
        if (taskId === `loop:${loopId}:r${round}:feedback` &&
            entry.task_type === "feedback") {
            document.feedback = entry;
        }
        else if (taskId.endsWith(":feedback")) {
            throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: round ${round} feedback task identity is invalid`, loopId);
        }
        else {
            document.events = [
                ...document.events.filter((event) => event.task_id !== entry.task_id),
                entry,
            ];
        }
        const transactionEntries = [document.feedback, entry].filter((candidate) => candidate !== undefined &&
            isRecord(candidate.loop_lineage?.round_transaction));
        for (const transactionEntry of transactionEntries) {
            const issue = transactionIdentityIssue(transactionEntry, { loopId, round });
            if (issue) {
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: round ${round} transaction identity is invalid: ${issue}`, loopId);
            }
        }
        const transactionRaw = document.feedback?.loop_lineage?.round_transaction ??
            entry.loop_lineage?.round_transaction;
        if (transactionRaw !== undefined &&
            (!isRecord(transactionRaw) ||
                parseRoundTransactionSnapshot(transactionRaw.snapshot) === null)) {
            throw new StorageCorruptionError("invalid_format", "LoopStore refuses an unreadable round transaction; only a complete committed snapshot may be written", loopId);
        }
        // Canonical key order, so re-appending identical facts produces identical
        // bytes (and therefore a zero-side-effect no-op instead of a new hash).
        const position = segment.documents.indexOf(document);
        segment.documents[position] = {
            round: document.round,
            ...(document.feedback ? { feedback: document.feedback } : {}),
            events: document.events,
        };
    }
    /** Read the directory, publishing nothing. `null` means the loop has no
     *  store directory yet; a v1 directory is a hard legacy error. */
    readDirectory(loopId, prior) {
        const path = this.directoryPath(loopId);
        let fingerprint = statFingerprint(path);
        if (!fingerprint) {
            const dir = this.loopDir(loopId);
            if (existsSync(join(dir, "rounds")) || existsSync(join(dir, "governance"))) {
                throw new LegacyStoreError(loopId, 1, "Unsegmented history without metadata.json.");
            }
            if (!existsSync(join(dir, "history")))
                return null;
            // A concurrent first publish may have created both files since stat.
            fingerprint = statFingerprint(path);
            if (!fingerprint)
                throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: history exists without metadata.json`, loopId);
        }
        if (prior?.document.loopId === loopId && sameFingerprint(prior.fingerprint, fingerprint)) {
            return prior;
        }
        let raw;
        try {
            raw = JSON.parse(readFileSync(path, "utf8"));
        }
        catch (error) {
            if (error.code === "ENOENT")
                return null;
            throw new StorageCorruptionError("invalid_json", `Loop ${loopId}: metadata.json is not valid JSON: ${error.message}`, loopId);
        }
        if (isRecord(raw) && (raw.schemaVersion === 1 || raw.schemaVersion === 2)) {
            throw new LegacyStoreError(loopId, raw.schemaVersion, "Unsupported loop directory.");
        }
        const document = validateLoopDirectory(raw, loopId);
        return { document, fingerprint };
    }
    /** A read that must not silently treat a current session-without-directory as an
     *  empty loop. */
    readDirectoryOrCorrupt(loopId, prior) {
        const directory = this.readDirectory(loopId, prior);
        if (directory)
            return directory;
        if (this.readSession(loopId)) {
            throw new StorageCorruptionError("invalid_format", `Loop ${loopId}: a session exists without its store directory document`, loopId);
        }
        return null;
    }
    /** One consistent read window over the directory and every segment it
     *  references. A directory change mid-read restarts the read (at most three
     *  attempts); a segment reclaimed by a concurrent GC also restarts it. */
    withStableDirectory(loopId, read, checkSession = false, verify = this.needsVerification.has(loopId)) {
        for (let attempt = 0; attempt < 3; attempt++) {
            const prior = !verify && !this.lockDepth ? this.lastStableDirectory : undefined;
            this.lastStableDirectory = undefined;
            const directory = checkSession
                ? this.readDirectoryOrCorrupt(loopId, prior)
                : this.readDirectory(loopId, prior);
            if (!directory)
                return null;
            try {
                const window = read(directory.document);
                const after = statFingerprint(this.directoryPath(loopId));
                if (!after || !sameFingerprint(directory.fingerprint, after))
                    continue;
                this.lastStableDirectory = directory;
                return window;
            }
            catch (error) {
                if (error instanceof StorageCorruptionError && error.kind === "segment_missing") {
                    const after = statFingerprint(this.directoryPath(loopId));
                    if (!after || !sameFingerprint(directory.fingerprint, after))
                        continue;
                }
                throw error;
            }
        }
        throw new StorageCorruptionError("read_unstable", `Loop ${loopId}: history changed while it was being read; retry`, loopId);
    }
    readHistory(loopId, directory, forceVerify) {
        const roundEntries = [];
        for (let index = 0; index < directory.rounds.length; index++) {
            const segment = this.loadSegment(loopId, "rounds", index, directory.rounds[index], index === directory.rounds.length - 1, forceVerify);
            for (const document of segment.documents) {
                if (document.feedback)
                    roundEntries.push(document.feedback);
                roundEntries.push(...document.events);
            }
        }
        const governance = [];
        for (let index = 0; index < directory.governance.length; index++) {
            const segment = this.loadSegment(loopId, "governance", index, directory.governance[index], index === directory.governance.length - 1, forceVerify);
            governance.push(...this.governanceEntryList(loopId, segment));
        }
        governance.sort((left, right) => left.event_sequence - right.event_sequence);
        return { roundEntries, governanceEntries: governance };
    }
    governanceEntryList(loopId, segment) {
        const cached = this.governanceEntries.get(segment);
        if (cached)
            return cached;
        const first = segmentFirstNumber(segment.index);
        const entries = segment.documents.map((document, position) => {
            if (document.schemaVersion === GOVERNANCE_EVENT_SCHEMA_VERSION) {
                const event = document.event;
                return Object.freeze({
                    task_id: `loop:${loopId}:governance:${event.eventId}`,
                    task_type: "governance_event",
                    loop_id: loopId,
                    timestamp: event.createdAt,
                    governance_event: event,
                    event_sequence: event.eventSequence,
                });
            }
            const decoded = decodeGovernanceHistoryDocument(document, first + position, loopId);
            const eventId = decoded.status === "unavailable"
                ? decoded.eventId
                : `event-${first + position}`;
            return Object.freeze({
                task_id: `loop:${loopId}:governance:${eventId}`,
                task_type: "governance_event",
                loop_id: loopId,
                governance_unavailable: Object.freeze({
                    eventId,
                    schemaVersion: document.schemaVersion,
                }),
            });
        });
        const frozen = Object.freeze(entries);
        for (const entry of frozen)
            verifiedHistoryEntries.add(entry);
        this.governanceEntries.set(segment, frozen);
        return frozen;
    }
    /** Full read, hash verification, structural validation, deep freeze and
     *  cache admission for one referenced segment. */
    loadSegment(loopId, kind, index, hash, isLast, forceVerify) {
        const path = this.segmentPath(loopId, kind, hash);
        const key = this.segmentKey(loopId, kind, index);
        if (!forceVerify) {
            const fingerprint = statFingerprint(path);
            if (!fingerprint)
                throw this.segmentMissing(loopId, kind, hash);
            if (fingerprint.ino !== 0n) {
                const cached = this.segmentCache.get(key, fingerprint);
                // A formerly partial tail cannot become an interior segment.
                if (cached?.hash === hash &&
                    (isLast || cached.segment.documents.length === SEGMENT_DOCUMENT_COUNT)) {
                    return cached.segment;
                }
            }
        }
        let before = statFingerprint(path);
        if (!before)
            throw this.segmentMissing(loopId, kind, hash);
        let bytes;
        try {
            bytes = readFileSync(path);
        }
        catch (error) {
            if (error.code === "ENOENT") {
                throw this.segmentMissing(loopId, kind, hash);
            }
            throw error;
        }
        let after = statFingerprint(path);
        if (!after)
            throw this.segmentMissing(loopId, kind, hash);
        if (!sameFingerprint(before, after)) {
            // A segment is immutable; a changed file is external interference or a
            // replacement. One consistent re-read decides.
            before = after;
            try {
                bytes = readFileSync(path);
            }
            catch (error) {
                if (error.code === "ENOENT") {
                    throw this.segmentMissing(loopId, kind, hash);
                }
                throw error;
            }
            after = statFingerprint(path);
            if (!after || !sameFingerprint(before, after)) {
                throw new StorageCorruptionError("read_unstable", `Loop ${loopId}: ${kind} segment ${hash} changed while reading`, loopId);
            }
        }
        const actual = segmentHash(bytes);
        if (actual !== hash) {
            throw new StorageCorruptionError("segment_hash_mismatch", `Loop ${loopId}: ${kind} segment ${hash} hashes to ${actual}`, loopId);
        }
        let raw;
        try {
            raw = JSON.parse(bytes.toString("utf8"));
        }
        catch (error) {
            throw new StorageCorruptionError("invalid_json", `Loop ${loopId}: ${kind} segment ${hash} is not valid JSON: ${error.message}`, loopId);
        }
        const segment = freezeHistoryDocument(kind === "rounds"
            ? parseRoundHistorySegment(raw, { loopId, index, isLast })
            : parseGovernanceHistorySegment(raw, { loopId, index, isLast }));
        this.registerSegmentEntries(segment);
        if (after.ino !== 0n && bytes.length <= MAX_CACHED_SEGMENT_BYTES) {
            this.segmentCache.set(key, {
                segment,
                hash,
                fingerprint: after,
                bytes: bytes.length,
            });
        }
        return segment;
    }
    /** Validate the serialized documents before the directory can reference
     *  them. A failed directory publish may leave an orphan, but a cache entry
     *  is usable only for the exact hash named by the current directory. */
    publishSegment(loopId, kind, index, isLast, hash, path, bytes) {
        const raw = JSON.parse(bytes.toString("utf8"));
        const segment = freezeHistoryDocument(kind === "rounds"
            ? parseRoundHistorySegment(raw, { loopId, index, isLast })
            : parseGovernanceHistorySegment(raw, { loopId, index, isLast }));
        this.publishImmutable(path, bytes, hash, loopId);
        this.registerSegmentEntries(segment);
        const fingerprint = statFingerprint(path);
        if (!fingerprint || fingerprint.ino === 0n ||
            bytes.length > MAX_CACHED_SEGMENT_BYTES)
            return;
        this.segmentCache.set(this.segmentKey(loopId, kind, index), {
            segment,
            hash,
            fingerprint,
            bytes: bytes.length,
        });
    }
    registerSegmentEntries(segment) {
        verifiedHistoryEntries.add(segment);
        if (segment.kind === "rounds") {
            for (const document of segment.documents) {
                if (document.feedback)
                    verifiedHistoryEntries.add(document.feedback);
                for (const event of document.events)
                    verifiedHistoryEntries.add(event);
            }
            return;
        }
        for (const document of segment.documents) {
            if (isRecord(document.event))
                verifiedHistoryEntries.add(document.event);
        }
    }
    publishImmutable(path, bytes, hash, loopId) {
        try {
            atomicWriteFile(path, bytes, true);
        }
        catch (error) {
            const code = error.code;
            if (code !== "EEXIST" && code !== "publication_uncertain")
                throw error;
            // Content addressing: an existing file at this name must carry exactly
            // these bytes, or the object namespace is corrupt.
            let existing;
            try {
                existing = readFileSync(path);
            }
            catch {
                throw error;
            }
            if (segmentHash(existing) !== hash) {
                throw new StorageCorruptionError("segment_hash_mismatch", `Loop ${loopId}: an existing segment ${hash} carries different bytes`, loopId);
            }
            syncDirectory(dirname(path));
        }
    }
    publishDirectory(loopId, document) {
        try {
            this.atomicWrite(this.directoryPath(loopId), document);
        }
        catch (error) {
            // The published segment objects stay as orphans; the current directory
            // remains the only authority. Force the next read to validate fully.
            this.segmentCache.deleteByPrefix(this.cachePrefix(loopId));
            this.needsVerification.add(loopId);
            this.sweptLoops.delete(loopId);
            if (error.code !== "publication_uncertain")
                throw error;
            // rename succeeded but syncing the parent failed. Under the writer
            // lock, verify the exact root and every named segment before retrying
            // only the sync. Never repeat the append or accept a different root.
            const current = this.readDirectory(loopId);
            if (!current || JSON.stringify(current.document) !== JSON.stringify(document))
                throw error;
            this.readHistory(loopId, current.document, true);
            try {
                syncDirectory(this.loopDir(loopId));
            }
            catch {
                throw error;
            }
            this.needsVerification.delete(loopId);
        }
    }
    /** Reclaim segments the just-published directory no longer references. The
     *  directory is re-read and confirmed first; a removal failure keeps the
     *  orphan for a later maintenance pass. */
    collectGarbage(loopId, replaced) {
        try {
            const current = this.readDirectory(loopId);
            if (!current)
                return;
            const referenced = new Set([
                ...current.document.rounds,
                ...current.document.governance,
            ]);
            for (const item of replaced) {
                if (referenced.has(item.hash))
                    continue;
                rmSync(item.path, { force: true });
            }
            if (this.sweptLoops.has(loopId))
                return;
            for (const kind of ["rounds", "governance"]) {
                const dir = join(this.loopDir(loopId), "history", kind);
                if (!existsSync(dir))
                    continue;
                for (const file of readdirSync(dir)) {
                    if (/\.tmp\.[0-9a-f]{8}$/.test(file)) {
                        rmSync(join(dir, file), { force: true });
                        continue;
                    }
                    if (!/^[0-9a-f]{64}\.json$/.test(file))
                        continue;
                    const hash = file.slice(0, -5);
                    if (referenced.has(hash))
                        continue;
                    rmSync(join(dir, file), { force: true });
                }
            }
            this.sweptLoops.add(loopId);
        }
        catch {
            // Retry the sweep at the next successful publication.
            this.sweptLoops.delete(loopId);
        }
    }
    segmentMissing(loopId, kind, hash) {
        return new StorageCorruptionError("segment_missing", `Loop ${loopId}: ${kind} segment ${hash} is referenced but missing`, loopId);
    }
    segmentKey(loopId, kind, index) {
        return `${this.cachePrefix(loopId)}${kind}\u0000${index}`;
    }
    cachePrefix(loopId) {
        return `${this.root}\u0000${loopId}\u0000`;
    }
    directoryPath(loopId) {
        return join(this.loopDir(loopId), "metadata.json");
    }
    segmentPath(loopId, kind, hash) {
        return join(this.loopDir(loopId), "history", kind, `${hash}.json`);
    }
    /** The loop's durable directory. Public so the checkpoint store can place
     *  content-addressed recovery material under the SAME runtime state root. */
    loopDir(loopId) {
        const hash = createHash("sha256").update(loopId).digest("hex");
        return join(this.root, "loops", hash);
    }
    atomicWrite(path, value) {
        atomicWriteFile(path, JSON.stringify(value, null, 2));
    }
}
//# sourceMappingURL=loop-store.js.map