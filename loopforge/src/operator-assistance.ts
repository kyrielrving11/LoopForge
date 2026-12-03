/** v4.1.5 — Operator Assistance facts.
 *
 *  An Agent-requested, operator-provided answer for ONE held round. The Vault
 *  entry is the ONLY authority. The canonical state, the derived state file,
 *  the prompt, the status view and audit/replay/explain are projections of
 *  these records:
 *
 *    Vault request/response record
 *      -> OperatorAssistanceFact[] in CanonicalLoopState
 *      -> state file renders the full bodies and provenance
 *      -> prompt renders a state-hash-bound section reference, or inlines the
 *         bodies when the state file is disabled.
 *
 *  The record is not a round, a governance event, machine evidence, an Agent
 *  report, Operator Acceptance or Loop Memory. It never advances the round
 *  cursor and never enters the branch walker, progress, EvidencePosture or
 *  the evidence posture.
 *
 *  This module is pure: no I/O, no policy, no clock, no randomness. Entry
 *  ids are supplied by the caller's store path; the record timestamps are the
 *  facts it renders.
 */

import { createHash, randomUUID } from "node:crypto";
import type { VaultEntry } from "./loop-store.js";
import { isRecord } from "./token-utils.js";

export const OPERATOR_ASSISTANCE_SCHEMA_VERSION = 1 as const;

export const OPERATOR_ASSISTANCE_LIMITS = {
  questionMax: 1000,
  blockerMax: 1000,
  contextMax: 2000,
  attemptedMax: 20,
  attemptedItemMax: 300,
  responseMax: 8000,
  maxExchangesPerRound: 8,
} as const;

const REQUEST_ID_PATTERN = /^oa-[0-9a-f]{16}$/;

export const OPERATOR_ASSISTANCE_TASK_TYPES = {
  request: "operator_assistance_request",
  response: "operator_assistance_response",
} as const;

export type OperatorAssistanceKind = keyof typeof OPERATOR_ASSISTANCE_TASK_TYPES;

export interface OperatorAssistanceRequestRecord {
  schemaVersion: typeof OPERATOR_ASSISTANCE_SCHEMA_VERSION;
  requestId: string;
  loopId: string;
  round: number;
  attempt: number;
  branchId: string;
  transactionId: string;
  sessionId: string;
  question: string;
  blocker: string;
  context: string | null;
  attempted: string[];
  requestedAt: string;
}

export interface OperatorAssistanceResponseRecord {
  schemaVersion: typeof OPERATOR_ASSISTANCE_SCHEMA_VERSION;
  requestId: string;
  loopId: string;
  round: number;
  attempt: number;
  branchId: string;
  transactionId: string;
  sessionId: string;
  response: string;
  respondedAt: string;
}

/** The one projection the compiler, state file and prompt render. It is NOT
 *  persisted: the Vault records above remain the authority. */
export interface OperatorAssistanceFact {
  requestId: string;
  round: number;
  requestedAttempt: number;
  requestedAt: string;
  question: string;
  blocker: string;
  context: string | null;
  attempted: string[];
  response: string;
  respondedAt: string;
}

/** The read-only view a paused session / status response returns. The full
 *  bodies stay in the Vault record and the derived state file. */
export interface PendingOperatorRequestView {
  requestId: string;
  round: number;
  attempt: number;
  question: string | null;
  blocker: string | null;
  status: "awaiting_operator" | "answered_prompt_pending" | "unavailable";
  /** Present for an unavailable record: why it cannot be read. */
  detail?: string;
}

/** A held prompt reference that cannot be projected into a complete exchange.
 *  This is a read-only diagnostic; it is never a round fact or Agent claim. */
export interface OperatorAssistanceDiagnostic {
  requestId: string;
  status: "unavailable";
  detail: string;
}

export type OperatorAssistanceDecode =
  | { status: "request"; record: OperatorAssistanceRequestRecord }
  | { status: "response"; record: OperatorAssistanceResponseRecord }
  | { status: "unavailable"; taskId: string; schemaVersion: number }
  | { status: "invalid"; taskId: string; detail: string };

export type OperatorAssistanceRecordErrorCode =
  | "assistance_unavailable"
  | "assistance_invalid"
  | "assistance_limit";

/** A structural defect in the assistance facts referenced by a compile or an
 *  operation. Callers map it to the stable tool error code and fail closed. */
export class OperatorAssistanceError extends Error {
  readonly code: OperatorAssistanceRecordErrorCode;
  readonly requestId: string | null;
  constructor(
    code: OperatorAssistanceRecordErrorCode,
    message: string,
    requestId: string | null = null,
  ) {
    super(message);
    this.name = "OperatorAssistanceError";
    this.code = code;
    this.requestId = requestId;
  }
}

// ── Identity ────────────────────────────────────────────────────────────────

export function deriveOperatorAssistanceRequestId(input: {
  loopId: string;
  branchId: string;
  round: number;
  attempt: number;
  transactionId: string;
}): string {
  const canonical = JSON.stringify([
    OPERATOR_ASSISTANCE_SCHEMA_VERSION,
    input.loopId,
    input.branchId,
    input.round,
    input.attempt,
    input.transactionId,
  ]);
  return `oa-${createHash("sha256").update(canonical).digest("hex").slice(0, 16)}`;
}

export function operatorAssistanceTaskId(input: {
  loopId: string;
  round: number;
  requestId: string;
  kind: OperatorAssistanceKind;
}): string {
  return `loop:${input.loopId}:r${input.round}:assistance:${input.requestId}:${input.kind}`;
}

export function isOperatorAssistanceTaskType(value: unknown): value is string {
  return value === OPERATOR_ASSISTANCE_TASK_TYPES.request ||
    value === OPERATOR_ASSISTANCE_TASK_TYPES.response;
}

export function isOperatorAssistanceRequestId(value: unknown): value is string {
  return typeof value === "string" && REQUEST_ID_PATTERN.test(value);
}

// ── Builders ────────────────────────────────────────────────────────────────

export interface BuildOperatorAssistanceRequestInput {
  loopId: string;
  round: number;
  attempt: number;
  branchId: string;
  transactionId: string;
  sessionId: string;
  question: string;
  blocker: string;
  context?: string;
  attempted?: string[];
  requestedAt?: string;
}

export function buildOperatorAssistanceRequestEntry(
  input: BuildOperatorAssistanceRequestInput,
): VaultEntry {
  const requestId = deriveOperatorAssistanceRequestId(input);
  const requestedAt = input.requestedAt ?? new Date().toISOString();
  const record: OperatorAssistanceRequestRecord = {
    schemaVersion: OPERATOR_ASSISTANCE_SCHEMA_VERSION,
    requestId,
    loopId: input.loopId,
    round: input.round,
    attempt: input.attempt,
    branchId: input.branchId,
    transactionId: input.transactionId,
    sessionId: input.sessionId,
    question: input.question,
    blocker: input.blocker,
    context: input.context ?? null,
    attempted: [...(input.attempted ?? [])],
    requestedAt,
  };
  return {
    id: randomUUID(),
    task_id: operatorAssistanceTaskId({
      loopId: input.loopId,
      round: input.round,
      requestId,
      kind: "request",
    }),
    task_type: OPERATOR_ASSISTANCE_TASK_TYPES.request,
    loop_id: input.loopId,
    timestamp: requestedAt,
    operator_assistance_request: record,
    loop_lineage: {
      round: input.round,
      attempt: input.attempt,
      request_id: requestId,
      transaction_id: input.transactionId,
      branch_id: input.branchId,
    },
  };
}

export interface BuildOperatorAssistanceResponseInput {
  request: OperatorAssistanceRequestRecord;
  sessionId: string;
  response: string;
  respondedAt?: string;
}

export function buildOperatorAssistanceResponseEntry(
  input: BuildOperatorAssistanceResponseInput,
): VaultEntry {
  const respondedAt = input.respondedAt ?? new Date().toISOString();
  const request = input.request;
  const record: OperatorAssistanceResponseRecord = {
    schemaVersion: OPERATOR_ASSISTANCE_SCHEMA_VERSION,
    requestId: request.requestId,
    loopId: request.loopId,
    round: request.round,
    attempt: request.attempt,
    branchId: request.branchId,
    transactionId: request.transactionId,
    sessionId: input.sessionId,
    response: input.response,
    respondedAt,
  };
  return {
    id: randomUUID(),
    task_id: operatorAssistanceTaskId({
      loopId: request.loopId,
      round: request.round,
      requestId: request.requestId,
      kind: "response",
    }),
    task_type: OPERATOR_ASSISTANCE_TASK_TYPES.response,
    loop_id: request.loopId,
    timestamp: respondedAt,
    operator_assistance_response: record,
    loop_lineage: {
      round: request.round,
      attempt: request.attempt,
      request_id: request.requestId,
      transaction_id: request.transactionId,
      branch_id: request.branchId,
    },
  };
}

// ── Strict decoding ─────────────────────────────────────────────────────────

function text(value: unknown, max: number, allowEmpty = false): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!allowEmpty && trimmed.length === 0) return null;
  if (trimmed.length > max) return null;
  return trimmed;
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1
    ? value
    : null;
}

function isoTime(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

function stringList(value: unknown, maxItems: number, maxChars: number): string[] | null {
  if (!Array.isArray(value) || value.length > maxItems) return null;
  const out: string[] = [];
  for (const item of value) {
    const normalized = text(item, maxChars);
    if (normalized === null) return null;
    out.push(normalized);
  }
  return out;
}

function invalid(taskId: string, detail: string): OperatorAssistanceDecode {
  return { status: "invalid", taskId, detail };
}

function recordIdentityIssue(input: {
  entry: VaultEntry;
  kind: OperatorAssistanceKind;
  record: {
    requestId: string;
    loopId: string;
    round: number;
    attempt: number;
    branchId: string;
    transactionId: string;
  };
  expectedTimestamp: string;
}): string | null {
  const { entry, kind, record } = input;
  const lineage = isRecord(entry.loop_lineage) ? entry.loop_lineage : {};
  if (entry.loop_id !== record.loopId) {
    return "entry loop_id does not match the record";
  }
  if (entry.task_id !== operatorAssistanceTaskId({
    loopId: record.loopId,
    round: record.round,
    requestId: record.requestId,
    kind,
  })) {
    return "entry task_id does not match the record identity";
  }
  if (lineage.round !== record.round ||
      lineage.attempt !== record.attempt ||
      lineage.request_id !== record.requestId ||
      lineage.transaction_id !== record.transactionId ||
      lineage.branch_id !== record.branchId) {
    return "entry loop_lineage does not match the record identity";
  }
  if (entry.timestamp !== input.expectedTimestamp) {
    return "entry timestamp does not match the record timestamp";
  }
  return null;
}

/** Decode one flat Vault entry. `null` means the entry is not an Operator
 *  Assistance record. Unknown schema versions are reported as unavailable;
 *  malformed current records are invalid. Never coerced to empty. */
export function decodeOperatorAssistanceEntry(
  entry: VaultEntry,
): OperatorAssistanceDecode | null {
  const kind = entry.task_type === OPERATOR_ASSISTANCE_TASK_TYPES.request
    ? "request"
    : entry.task_type === OPERATOR_ASSISTANCE_TASK_TYPES.response
      ? "response"
      : null;
  if (!kind) return null;
  const taskId = typeof entry.task_id === "string" ? entry.task_id : "";
  const raw = kind === "request"
    ? entry.operator_assistance_request
    : entry.operator_assistance_response;
  if (!isRecord(raw)) return invalid(taskId, "record payload is missing or not an object");
  const version = raw.schemaVersion;
  if (typeof version !== "number" || !Number.isInteger(version)) {
    return invalid(taskId, "record schemaVersion is missing or malformed");
  }
  if (version !== OPERATOR_ASSISTANCE_SCHEMA_VERSION) {
    return { status: "unavailable", taskId, schemaVersion: version };
  }
  const requestId = typeof raw.requestId === "string" ? raw.requestId : "";
  if (!REQUEST_ID_PATTERN.test(requestId)) {
    return invalid(taskId, "record requestId is malformed");
  }
  const loopId = text(raw.loopId, 200);
  const round = positiveInt(raw.round);
  const attempt = positiveInt(raw.attempt);
  const branchId = text(raw.branchId, 300);
  const transactionId = text(raw.transactionId, 300);
  const sessionId = text(raw.sessionId, 300);
  if (!loopId || round === null || attempt === null || !branchId ||
      !transactionId || !sessionId) {
    return invalid(taskId, "record identity is incomplete");
  }
  if (kind === "request") {
    const question = text(raw.question, OPERATOR_ASSISTANCE_LIMITS.questionMax);
    const blocker = text(raw.blocker, OPERATOR_ASSISTANCE_LIMITS.blockerMax);
    const context = raw.context === null
      ? null
      : text(raw.context, OPERATOR_ASSISTANCE_LIMITS.contextMax, true);
    const attempted = stringList(
      raw.attempted,
      OPERATOR_ASSISTANCE_LIMITS.attemptedMax,
      OPERATOR_ASSISTANCE_LIMITS.attemptedItemMax,
    );
    const requestedAt = isoTime(raw.requestedAt);
    if (!question || !blocker || (raw.context !== null && context === null) ||
        attempted === null || !requestedAt) {
      return invalid(taskId, "request payload is incomplete");
    }
    const record: OperatorAssistanceRequestRecord = {
      schemaVersion: OPERATOR_ASSISTANCE_SCHEMA_VERSION,
      requestId, loopId, round, attempt, branchId, transactionId, sessionId,
      question, blocker, context, attempted, requestedAt,
    };
    const issue = recordIdentityIssue({
      entry, kind, record, expectedTimestamp: requestedAt,
    });
    return issue ? invalid(taskId, issue) : { status: "request", record };
  }
  const response = text(raw.response, OPERATOR_ASSISTANCE_LIMITS.responseMax);
  const respondedAt = isoTime(raw.respondedAt);
  if (!response || !respondedAt) {
    return invalid(taskId, "response payload is incomplete");
  }
  const record: OperatorAssistanceResponseRecord = {
    schemaVersion: OPERATOR_ASSISTANCE_SCHEMA_VERSION,
    requestId, loopId, round, attempt, branchId, transactionId, sessionId,
    response, respondedAt,
  };
  const issue = recordIdentityIssue({
    entry, kind, record, expectedTimestamp: respondedAt,
  });
  return issue ? invalid(taskId, issue) : { status: "response", record };
}

// ── Loading and resolution ──────────────────────────────────────────────────

export interface OperatorAssistanceIndex {
  /** Request records in entry order. */
  requests: OperatorAssistanceRequestRecord[];
  requestsById: Map<string, OperatorAssistanceRequestRecord>;
  responsesById: Map<string, OperatorAssistanceResponseRecord>;
  invalid: Array<{ taskId: string; detail: string }>;
  unavailable: Array<{ taskId: string; schemaVersion: number }>;
  /** Request ids that appear more than once (ambiguous identity). */
  ambiguousRequestIds: Set<string>;
  /** Response ids whose request is missing or does not match. */
  orphanResponseIds: Set<string>;
}

function pairIssue(
  request: OperatorAssistanceRequestRecord,
  response: OperatorAssistanceResponseRecord,
): string | null {
  if (response.requestId !== request.requestId) return "response requestId mismatch";
  if (response.loopId !== request.loopId ||
      response.round !== request.round ||
      response.attempt !== request.attempt ||
      response.branchId !== request.branchId ||
      response.transactionId !== request.transactionId) {
    return "response identity does not match its request";
  }
  return null;
}

export function loadOperatorAssistance(
  entries: ReadonlyArray<VaultEntry>,
): OperatorAssistanceIndex {
  const index: OperatorAssistanceIndex = {
    requests: [],
    requestsById: new Map(),
    responsesById: new Map(),
    invalid: [],
    unavailable: [],
    ambiguousRequestIds: new Set(),
    orphanResponseIds: new Set(),
  };
  for (const entry of entries) {
    const decoded = decodeOperatorAssistanceEntry(entry);
    if (!decoded) continue;
    if (decoded.status === "invalid") {
      index.invalid.push({ taskId: decoded.taskId, detail: decoded.detail });
      continue;
    }
    if (decoded.status === "unavailable") {
      index.unavailable.push({
        taskId: decoded.taskId,
        schemaVersion: decoded.schemaVersion,
      });
      continue;
    }
    if (decoded.status === "request") {
      const record = decoded.record;
      if (index.requestsById.has(record.requestId)) {
        const existing = index.requestsById.get(record.requestId)!;
        if (existing.round !== record.round ||
            existing.transactionId !== record.transactionId) {
          index.ambiguousRequestIds.add(record.requestId);
          index.invalid.push({
            taskId: entry.task_id ?? record.requestId,
            detail: "request id appears with a different identity",
          });
          continue;
        }
        index.invalid.push({
          taskId: entry.task_id ?? record.requestId,
          detail: "duplicate request record",
        });
        continue;
      }
      index.requestsById.set(record.requestId, record);
      index.requests.push(record);
      continue;
    }
    const record = decoded.record;
    if (index.responsesById.has(record.requestId)) {
      index.invalid.push({
        taskId: entry.task_id ?? record.requestId,
        detail: "duplicate response record",
      });
      continue;
    }
    index.responsesById.set(record.requestId, record);
  }
  for (const [requestId, response] of index.responsesById) {
    const request = index.requestsById.get(requestId);
    if (!request || pairIssue(request, response) !== null) {
      index.orphanResponseIds.add(requestId);
    }
  }
  return index;
}

function unavailableDetail(index: OperatorAssistanceIndex, requestId: string): string {
  const invalid = index.invalid.find((item) => item.taskId.includes(requestId));
  if (invalid) return invalid.detail;
  const unavailable = index.unavailable.find((item) => item.taskId.includes(requestId));
  if (unavailable) {
    return `unsupported operator-assistance schema ${unavailable.schemaVersion}`;
  }
  return "operator-assistance record is missing or unreadable";
}

/** Resolve the exchanges a prompt carries. A prompt only carries ANSWERED
 *  exchanges; a missing request or response, an ambiguous id, or an id from a
 *  different round fails closed. The order is exactly the referenced order. */
export function resolveOperatorAssistance(
  entries: ReadonlyArray<VaultEntry>,
  requestIds: ReadonlyArray<string>,
  pendingRequestId: string | undefined,
  expected: { loopId: string; round: number },
): OperatorAssistanceFact[] {
  const ids = [...requestIds];
  if (pendingRequestId !== undefined && !ids.includes(pendingRequestId)) {
    ids.push(pendingRequestId);
  }
  if (ids.length === 0) return [];
  if (ids.length > OPERATOR_ASSISTANCE_LIMITS.maxExchangesPerRound) {
    throw new OperatorAssistanceError(
      "assistance_limit",
      `A round may carry at most ` +
        `${OPERATOR_ASSISTANCE_LIMITS.maxExchangesPerRound} operator exchanges.`,
    );
  }
  const seen = new Set<string>();
  for (const id of ids) {
    if (!REQUEST_ID_PATTERN.test(id)) {
      throw new OperatorAssistanceError(
        "assistance_invalid",
        `operator-assistance request id is malformed: ${id}`,
        id,
      );
    }
    if (seen.has(id)) {
      throw new OperatorAssistanceError(
        "assistance_invalid",
        `operator-assistance request id is duplicated: ${id}`,
        id,
      );
    }
    seen.add(id);
  }
  const index = loadOperatorAssistance(entries);
  const facts: OperatorAssistanceFact[] = [];
  for (const requestId of ids) {
    if (index.ambiguousRequestIds.has(requestId)) {
      throw new OperatorAssistanceError(
        "assistance_unavailable",
        `operator-assistance request ${requestId} has an ambiguous identity`,
        requestId,
      );
    }
    const request = index.requestsById.get(requestId);
    if (!request) {
      throw new OperatorAssistanceError(
        "assistance_unavailable",
        `operator-assistance request ${requestId} is unavailable: ` +
          unavailableDetail(index, requestId),
        requestId,
      );
    }
    if (request.loopId !== expected.loopId || request.round !== expected.round) {
      throw new OperatorAssistanceError(
        "assistance_invalid",
        `operator-assistance request ${requestId} does not belong to ` +
          `loop ${expected.loopId} round ${expected.round}`,
        requestId,
      );
    }
    const response = index.responsesById.get(requestId);
    if (!response) {
      throw new OperatorAssistanceError(
        "assistance_unavailable",
        `operator-assistance request ${requestId} has no recorded response`,
        requestId,
      );
    }
    const issue = pairIssue(request, response);
    if (issue) {
      throw new OperatorAssistanceError(
        "assistance_unavailable",
        `operator-assistance request ${requestId}: ${issue}`,
        requestId,
      );
    }
    facts.push({
      requestId,
      round: request.round,
      requestedAttempt: request.attempt,
      requestedAt: request.requestedAt,
      question: request.question,
      blocker: request.blocker,
      context: request.context,
      attempted: [...request.attempted],
      response: response.response,
      respondedAt: response.respondedAt,
    });
  }
  return facts;
}

/** The open request for a held prompt (no response yet). Used by the
 *  running-session crash guard and by resume repair. */
export function findOpenOperatorRequest(
  entries: ReadonlyArray<VaultEntry>,
  expected: {
    loopId: string;
    round: number;
    attempt: number;
    branchId: string;
    transactionId: string;
  },
): OperatorAssistanceRequestRecord | null {
  const index = loadOperatorAssistance(entries);
  for (const request of index.requests) {
    if (request.loopId !== expected.loopId ||
        request.round !== expected.round ||
        request.attempt !== expected.attempt ||
        request.branchId !== expected.branchId ||
        request.transactionId !== expected.transactionId) {
      continue;
    }
    if (index.responsesById.has(request.requestId)) continue;
    return request;
  }
  return null;
}

/** The pending request named by the session document. */
export function findOperatorRequestById(
  entries: ReadonlyArray<VaultEntry>,
  loopId: string,
  requestId: string,
): {
  request: OperatorAssistanceRequestRecord | null;
  response: OperatorAssistanceResponseRecord | null;
  detail: string | null;
} {
  const index = loadOperatorAssistance(entries);
  const request = index.requestsById.get(requestId) ?? null;
  const response = index.responsesById.get(requestId) ?? null;
  if (request && request.loopId !== loopId) {
    return { request: null, response: null, detail: "request belongs to another loop" };
  }
  if (response && request === null) {
    return { request: null, response: null, detail: "response has no request record" };
  }
  if (request && response && pairIssue(request, response) !== null) {
    return { request, response: null, detail: "response does not match its request" };
  }
  return {
    request,
    response,
    detail: request && response
      ? null
      : unavailableDetail(index, requestId),
  };
}

// ── Rendering ───────────────────────────────────────────────────────────────

function quoted(textValue: string): string {
  const lines = textValue.replace(/\r\n?/g, "\n").split("\n");
  return lines.map((line) => (line.length > 0 ? `  > ${line}` : "  >")).join("\n");
}

function bulletBody(label: string, textValue: string): string {
  return `- ${label}:\n${quoted(textValue)}`;
}

function exchangeHeading(index: number, fact: OperatorAssistanceFact): string {
  return `### Exchange ${index + 1} — \`${fact.requestId}\``;
}

/** The derived state-file section. Full bodies and provenance live here; the
 *  Vault record remains the authority. The heading is fixed so the prompt's
 *  `#operator-assistance` pointer is stable. */
export function renderOperatorAssistanceState(
  facts: ReadonlyArray<OperatorAssistanceFact>,
  stateHash: string,
): string {
  if (facts.length === 0) return "";
  const lines: string[] = [
    "## Operator Assistance",
    "",
    "Current round only. Operator-provided, relayed by the Agent, not machine-verified.",
    "",
  ];
  facts.forEach((fact, index) => {
    lines.push(
      exchangeHeading(index, fact),
      `- request: round ${fact.round}, attempt ${fact.requestedAttempt}, ` +
        `requested at ${fact.requestedAt}`,
      bulletBody("question (Agent report)", fact.question),
      bulletBody("blocker (Agent report)", fact.blocker),
    );
    if (fact.context !== null && fact.context.length > 0) {
      lines.push(bulletBody("context (Agent report)", fact.context));
    }
    if (fact.attempted.length > 0) {
      lines.push(bulletBody("attempted (Agent report)", fact.attempted.join("\n")));
    }
    lines.push(
      bulletBody(
        "operator response (operator-provided, relayed by the Agent, not machine-verified)",
        fact.response,
      ),
      `- responded at: ${fact.respondedAt}`,
      "",
    );
  });
  lines.push(
    "> Operator Assistance is external guidance for this round only. It is not",
    "> Machine Evidence, does not modify the Objective, Success Criteria, hard",
    "> constraints or permissions, and is not carried into later rounds. Save any",
    "> durable lesson with a memory_patch.",
    `> State hash: \`${stateHash.slice(0, 12)}\`.`,
    "",
  );
  return lines.join("\n").trimEnd() + "\n";
}

export interface RenderOperatorAssistancePromptOptions {
  stateFilePath: string;
  stateHash: string;
  /** When false, the full bodies are inlined (state file disabled). */
  includeBodies: boolean;
}

/** The one prompt section. With a state file it is a state-hash-bound
 *  pointer; without one it inlines the bodies so no pointer can dangle. */
export function renderOperatorAssistancePrompt(
  facts: ReadonlyArray<OperatorAssistanceFact>,
  options: RenderOperatorAssistancePromptOptions,
): string {
  if (facts.length === 0) return "";
  const lines: string[] = [
    `- ${facts.length} operator exchange(s) for this round: operator-provided, ` +
      "relayed by the Agent, not machine-verified.",
  ];
  if (options.includeBodies) {
    facts.forEach((fact, index) => {
      lines.push(
        `- Exchange ${index + 1} \`${fact.requestId}\` ` +
          `(round ${fact.round}, attempt ${fact.requestedAttempt}):`,
        bulletBody("question (Agent report)", fact.question),
        bulletBody(
          "operator response (operator-provided, relayed by the Agent, not machine-verified)",
          fact.response,
        ),
      );
    });
  } else {
    lines.push(
      `- Full question(s) and response(s): → ` +
        `\`${options.stateFilePath}#operator-assistance\` ` +
        `(state \`${options.stateHash.slice(0, 12)}\`).`,
    );
  }
  lines.push(
    "- You decide whether and how to use it. It does not modify the Objective, " +
      "Success Criteria, hard constraints, or permissions; it is not Machine Evidence.",
  );
  return lines.join("\n") + "\n";
}

// ── Audit projection ────────────────────────────────────────────────────────

export interface OperatorAssistanceAuditExchange {
  requestId: string;
  round: number;
  attempt: number;
  requestedAt: string;
  question: string;
  blocker: string;
  context: string | null;
  attempted: string[];
  response: string | null;
  respondedAt: string | null;
  state: "open" | "answered" | "abandoned";
  /** The committed round whose prompt carried this exchange, if any. */
  usedByRound: number | null;
}

export interface OperatorAssistanceAuditReport {
  exchanges: OperatorAssistanceAuditExchange[];
  invalid: Array<{ taskId: string; detail: string }>;
  unavailable: Array<{ taskId: string; schemaVersion: number }>;
}

function usedByRoundMap(
  rounds: ReadonlyArray<{
    round: number;
    promptArtifact?: { operatorAssistanceRequestIds?: string[] } | null;
  }>,
): Map<string, number> {
  const used = new Map<string, number>();
  for (const view of rounds) {
    for (const requestId of view.promptArtifact?.operatorAssistanceRequestIds ?? []) {
      if (!used.has(requestId)) used.set(requestId, view.round);
    }
  }
  return used;
}

/** Read-only audit/replay projection: every request, its answer (if any), and
 *  the committed round that used it. An open request on a terminal loop is
 *  reported as abandoned; no abandoned record is written. */
export function deriveOperatorAssistanceAudit(
  entries: ReadonlyArray<VaultEntry>,
  rounds: ReadonlyArray<{
    round: number;
    promptArtifact?: { operatorAssistanceRequestIds?: string[] } | null;
  }>,
  loopTerminal: boolean,
): OperatorAssistanceAuditReport {
  const index = loadOperatorAssistance(entries);
  const used = usedByRoundMap(rounds);
  const exchanges: OperatorAssistanceAuditExchange[] = [];
  for (const request of index.requests) {
    const response = index.responsesById.get(request.requestId) ?? null;
    const pairValid = response ? pairIssue(request, response) === null : true;
    const answered = response !== null && pairValid;
    exchanges.push({
      requestId: request.requestId,
      round: request.round,
      attempt: request.attempt,
      requestedAt: request.requestedAt,
      question: request.question,
      blocker: request.blocker,
      context: request.context,
      attempted: [...request.attempted],
      response: answered ? response!.response : null,
      respondedAt: answered ? response!.respondedAt : null,
      state: answered ? "answered" : loopTerminal ? "abandoned" : "open",
      usedByRound: used.get(request.requestId) ?? null,
    });
  }
  for (const requestId of index.orphanResponseIds) {
    const response = index.responsesById.get(requestId);
    if (!response) continue;
    index.invalid.push({
      taskId: operatorAssistanceTaskId({
        loopId: response.loopId,
        round: response.round,
        requestId,
        kind: "response",
      }),
      detail: "response has no matching request",
    });
  }
  return {
    exchanges,
    invalid: index.invalid,
    unavailable: index.unavailable,
  };
}
