/** v4.0.9: committed loop-level governance events.
 *
 *  One factual source, one decision per attempt. The event id is derived from
 *  the decision unit (loop/branch/round/attempt for enforcement decisions,
 *  loop for cancellation); the payload hash covers only the decision content.
 *  Nothing here reads the workspace, a session document or a gate result.
 */

import { createHash } from "node:crypto";
import {
  GOVERNANCE_EVENT_SCHEMA_VERSION,
  type CancelledEvent,
  type EnforcementRejectedEvent,
  type EnforcementTerminatedEvent,
  type GovernanceEvent,
  type RejectionGovernanceView,
  type StopReason,
  type TerminalGovernanceView,
} from "./protocol.js";
import type { VaultEntry } from "./loop-store.js";
import { isRecord } from "./token-utils.js";

export interface LoopGovernanceDocument {
  schemaVersion: typeof GOVERNANCE_EVENT_SCHEMA_VERSION;
  loopId: string;
  event: GovernanceEvent;
}

export type GovernanceDecodeResult =
  | { status: "ok"; event: GovernanceEvent }
  | { status: "unavailable"; eventId: string; schemaVersion: number }
  | { status: "invalid"; detail: string };

export type GovernanceAppendResult =
  | { status: "appended"; event: GovernanceEvent }
  | { status: "existing"; event: GovernanceEvent }
  | { status: "conflict"; existing: GovernanceEvent | null };

export interface GovernanceProjection {
  valid: boolean;
  invalidReason: string | null;
  terminal: TerminalGovernanceView | null;
  rejection: RejectionGovernanceView;
}

/** Stable JSON: object keys sorted, arrays kept in order. The event id and
 *  payload hash share this ONE serialization. */
export function canonicalGovernanceJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalGovernanceJson).join(",")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) =>
      `${JSON.stringify(key)}:${canonicalGovernanceJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalGovernanceJson(value)).digest("hex");
}

export function deriveGovernanceEventId(input: {
  kind: GovernanceEvent["kind"];
  loopId: string;
  branchId?: string;
  round?: number;
  attempt?: number;
}): string {
  const identity = input.kind === "cancelled"
    ? { kind: input.kind, loopId: input.loopId }
    : {
        kind: input.kind,
        loopId: input.loopId,
        branchId: input.branchId ?? "",
        round: input.round ?? 0,
        attempt: input.attempt ?? 0,
      };
  return `evt-${sha256(identity).slice(0, 24)}`;
}

/** The decision payload only. Context fields (session id, transaction id,
 *  round/attempt for cancellation) never change the hash. */
export function governancePayloadHash(event: GovernanceEvent): string {
  if (event.kind === "enforcement_rejected") {
    return sha256({
      kind: event.kind,
      checkId: event.checkId,
      reason: event.reason,
      notice: event.notice,
      findingIds: [...event.findingIds].sort(),
    });
  }
  if (event.kind === "enforcement_terminated") {
    return sha256({
      kind: event.kind,
      stopReason: event.stopReason,
      checkId: event.checkId,
      reason: event.reason,
      findingIds: [...event.findingIds].sort(),
    });
  }
  return sha256({ kind: event.kind, reason: event.reason });
}

function base(input: {
  kind: GovernanceEvent["kind"];
  loopId: string;
  branchId: string;
  round: number;
  attempt: number;
  transactionId: string | null;
  createdAt?: string;
}): {
  schemaVersion: typeof GOVERNANCE_EVENT_SCHEMA_VERSION;
  eventId: string;
  eventSequence: number;
  loopId: string;
  branchId: string;
  round: number;
  attempt: number;
  transactionId: string | null;
  createdAt: string;
} {
  return {
    schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
    eventId: deriveGovernanceEventId(input),
    eventSequence: 0,
    loopId: input.loopId,
    branchId: input.branchId,
    round: input.round,
    attempt: input.attempt,
    transactionId: input.transactionId,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

export function buildEnforcementRejectedEvent(input: {
  loopId: string;
  branchId: string;
  round: number;
  attempt: number;
  transactionId: string | null;
  checkId: string;
  reason: string;
  notice: string;
  findingIds: string[];
  createdAt?: string;
}): EnforcementRejectedEvent {
  const event: EnforcementRejectedEvent = {
    ...base({ ...input, kind: "enforcement_rejected" }),
    kind: "enforcement_rejected",
    checkId: input.checkId,
    reason: input.reason,
    notice: input.notice,
    findingIds: [...new Set(input.findingIds)].sort(),
    payloadHash: "",
  };
  event.payloadHash = governancePayloadHash(event);
  return event;
}

export function buildEnforcementTerminatedEvent(input: {
  loopId: string;
  branchId: string;
  round: number;
  attempt: number;
  transactionId: string | null;
  checkId: string | null;
  stopReason: StopReason;
  reason: string;
  findingIds: string[];
  createdAt?: string;
}): EnforcementTerminatedEvent {
  const event: EnforcementTerminatedEvent = {
    ...base({ ...input, kind: "enforcement_terminated" }),
    kind: "enforcement_terminated",
    checkId: input.checkId,
    stopReason: input.stopReason,
    reason: input.reason,
    findingIds: [...new Set(input.findingIds)].sort(),
    payloadHash: "",
  };
  event.payloadHash = governancePayloadHash(event);
  return event;
}

export function buildCancelledEvent(input: {
  loopId: string;
  branchId: string;
  round: number;
  attempt: number;
  transactionId: string | null;
  sessionId: string;
  createdAt?: string;
}): CancelledEvent {
  const event: CancelledEvent = {
    ...base({ ...input, kind: "cancelled" }),
    kind: "cancelled",
    sessionId: input.sessionId,
    reason: "cancelled",
    payloadHash: "",
  };
  event.payloadHash = governancePayloadHash(event);
  return event;
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function terminalKind(value: unknown): value is "enforcement_terminated" | "cancelled" {
  return value === "enforcement_terminated" || value === "cancelled";
}

const STOP_REASONS: ReadonlySet<string> = new Set([
  "completed", "failed", "blocked", "cancelled", "max_rounds",
  "stalled", "enforcement_terminated", "paused", "incomplete",
]);

export function isStopReason(value: unknown): value is StopReason {
  return typeof value === "string" && STOP_REASONS.has(value);
}

/** Decode one flat governance entry. Unsupported schemas are reported, not
 *  guessed; malformed current-schema documents are invalid. */
export function decodeGovernanceEntry(entry: VaultEntry): GovernanceDecodeResult | null {
  if (entry.task_type !== "governance_event") return null;
  const unavailable = isRecord(entry.governance_unavailable)
    ? entry.governance_unavailable
    : null;
  if (unavailable) {
    return {
      status: "unavailable",
      eventId: stringField(unavailable.eventId) ??
        stringField(entry.task_id) ?? "unknown",
      schemaVersion: typeof unavailable.schemaVersion === "number"
        ? unavailable.schemaVersion
        : -1,
    };
  }
  const raw = entry.governance_event;
  if (!isRecord(raw)) {
    return { status: "invalid", detail: "governance_event is missing or not an object" };
  }
  if (raw.schemaVersion !== GOVERNANCE_EVENT_SCHEMA_VERSION) {
    return {
      status: "unavailable",
      eventId: stringField(raw.eventId) ?? stringField(entry.task_id) ?? "unknown",
      schemaVersion: typeof raw.schemaVersion === "number" ? raw.schemaVersion : -1,
    };
  }
  const kind = raw.kind;
  if (kind !== "enforcement_rejected" && kind !== "enforcement_terminated" &&
      kind !== "cancelled") {
    return { status: "invalid", detail: `unknown governance kind: ${String(kind)}` };
  }
  const eventId = stringField(raw.eventId);
  const loopId = stringField(raw.loopId);
  const branchId = stringField(raw.branchId);
  const eventSequence = raw.eventSequence;
  const round = raw.round;
  const attempt = raw.attempt;
  const createdAt = stringField(raw.createdAt);
  const payloadHash = stringField(raw.payloadHash);
  if (!eventId || !loopId || !branchId || !createdAt || !payloadHash ||
      typeof eventSequence !== "number" || !Number.isInteger(eventSequence) ||
      eventSequence < 0 ||
      typeof round !== "number" || !Number.isInteger(round) || round < 1 ||
      typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1) {
    return { status: "invalid", detail: "governance event identity is incomplete" };
  }
  const transactionId = raw.transactionId === null
    ? null
    : stringField(raw.transactionId);
  if (raw.transactionId !== null && transactionId === null) {
    return { status: "invalid", detail: "transactionId must be a string or null" };
  }
  let findingIds: string[] = [];
  if (kind !== "cancelled") {
    if (!Array.isArray(raw.findingIds) ||
        !raw.findingIds.every((item) => typeof item === "string")) {
      return { status: "invalid", detail: "findingIds must be a string array" };
    }
    findingIds = stringArray(raw.findingIds);
  }
  let event: GovernanceEvent;
  if (kind === "enforcement_rejected") {
    const checkId = stringField(raw.checkId);
    const reason = stringField(raw.reason);
    const notice = typeof raw.notice === "string" ? raw.notice : null;
    if (!checkId || !reason || notice === null) {
      return { status: "invalid", detail: "rejection payload is incomplete" };
    }
    event = {
      schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
      eventId, eventSequence, loopId, kind, branchId, round, attempt,
      transactionId, createdAt, payloadHash, checkId, reason, notice, findingIds,
    };
  } else if (kind === "enforcement_terminated") {
    const reason = stringField(raw.reason);
    const stopReason = raw.stopReason;
    const checkId = raw.checkId === null ? null : stringField(raw.checkId);
    if (!reason || !isStopReason(stopReason) ||
        (raw.checkId !== null && checkId === null)) {
      return { status: "invalid", detail: "termination payload is incomplete" };
    }
    event = {
      schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
      eventId, eventSequence, loopId, kind, branchId, round, attempt,
      transactionId, createdAt, payloadHash, checkId,
      stopReason: stopReason as StopReason, reason, findingIds,
    };
  } else {
    const sessionId = stringField(raw.sessionId);
    if (!sessionId) {
      return { status: "invalid", detail: "cancellation payload is incomplete" };
    }
    event = {
      schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
      eventId, eventSequence, loopId, kind, branchId, round, attempt,
      transactionId, createdAt, payloadHash, sessionId, reason: "cancelled",
    };
  }
  if (deriveGovernanceEventId(event) !== event.eventId) {
    return { status: "invalid", detail: "eventId does not match the decision identity" };
  }
  if (governancePayloadHash(event) !== event.payloadHash) {
    return { status: "invalid", detail: "payloadHash does not match the event" };
  }
  return { status: "ok", event };
}

/** Derive terminal cause and rejection streak from the decoded event log. */
export function deriveGovernanceProjection(
  events: ReadonlyArray<GovernanceEvent>,
  input: {
    activeBranchId: string;
    knownBranchIds: ReadonlySet<string>;
    lastCommitted: { round: number; attempt: number } | null;
    committedStopReason: StopReason | null;
    hasUnavailable: boolean;
  },
): GovernanceProjection {
  const invalid = (reason: string): GovernanceProjection => ({
    valid: false,
    invalidReason: reason,
    terminal: null,
    rejection: { checkId: null, consecutive: 0, lastEventId: null },
  });
  if (input.hasUnavailable) {
    return invalid("an unsupported governance event schema is present");
  }
  const ordered = [...events].sort((a, b) => a.eventSequence - b.eventSequence);
  for (let index = 0; index < ordered.length; index++) {
    if (ordered[index]!.eventSequence !== index + 1) {
      return invalid("governance event sequence is not contiguous");
    }
  }
  const terminalEvents = ordered.filter((event) => terminalKind(event.kind));
  if (terminalEvents.length > 1) {
    return invalid("more than one terminal governance event exists");
  }
  const terminalEvent = terminalEvents[0];
  if (terminalEvent && input.committedStopReason !== null) {
    return invalid("a terminal governance event and a committed stop round both exist");
  }
  for (const event of ordered) {
    if (!input.knownBranchIds.has(event.branchId)) {
      return invalid(`governance event references unknown branch ${event.branchId}`);
    }
  }
  if (terminalEvent) {
    const terminalIndex = ordered.indexOf(terminalEvent);
    if (ordered.slice(terminalIndex + 1).some((event) =>
      event.kind === "enforcement_rejected")) {
      return invalid("a rejection event follows the terminal event");
    }
  }
  const terminated = terminalEvent?.kind === "enforcement_terminated"
    ? terminalEvent
    : null;
  const terminal: TerminalGovernanceView | null = terminalEvent
    ? {
        kind: terminated ? "enforcement_terminated" : "cancelled",
        stopReason: terminated ? terminated.stopReason : "cancelled",
        checkId: terminated?.checkId ?? null,
        reason: terminalEvent.reason,
        eventId: terminalEvent.eventId,
        eventSequence: terminalEvent.eventSequence,
        round: terminalEvent.round,
        attempt: terminalEvent.attempt,
      }
    : null;

  const last = input.lastCommitted;
  const rechained = ordered.filter(
    (event): event is EnforcementRejectedEvent =>
      event.kind === "enforcement_rejected" &&
      event.branchId === input.activeBranchId &&
      (last === null ||
        event.round > last.round ||
        (event.round === last.round && event.attempt > last.attempt)));
  let consecutive = 0;
  let checkId: string | null = null;
  let lastEventId: string | null = null;
  for (let index = rechained.length - 1; index >= 0; index--) {
    const event = rechained[index]!;
    if (checkId === null) {
      checkId = event.checkId;
      consecutive = 1;
      lastEventId = event.eventId;
      continue;
    }
    if (event.checkId !== checkId) break;
    consecutive++;
  }
  return {
    valid: true,
    invalidReason: null,
    terminal,
    rejection: { checkId, consecutive, lastEventId },
  };
}
