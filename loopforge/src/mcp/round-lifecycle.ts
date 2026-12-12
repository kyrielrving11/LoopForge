/** LoopForge MCP — Round lifecycle.
 *
 * The round state machine split out of SessionManager: crash recovery,
 * transaction execution, disposition result building, and the advance
 * pipeline. SessionManager owns "who may touch a session" (registry, queue,
 * leases); this class owns "what happens to a session" (state machine,
 * recovery, result building).
 *
 * The lifecycle depends on a narrow registry and explicit stores/providers;
 * session ownership, queues, and leases remain in SessionManager.
 */

import { randomUUID } from "node:crypto";
import { LoopForgeEngine } from "../engine.js";
import {
  makeLoopObjective,
} from "../protocol.js";
import type {
  CheckpointRef,
  EnforcementRejectedEvent,
  EvidencePosture,
  LoopCompileRequest,
  DreamDelivery,
  LoopCompileResponse,
  LoopMemoryPatch,
  OperatorAcceptance,
  PromptArtifact,
  PromptContextMode,
  PromptContextReason,
  RecoveryDirective,
  RecoveryRequest,
  RoundOutcome,
  SelfEvaluation,
  SubmissionDiagnostic,
  SubmissionHandle,
  SubmissionReceipt,
  VerificationFlag,
  LoopTerminalEvent,
  LoopTerminalSink,
  StopReason,
} from "../protocol.js";
import { captureEntrypointTrust } from "../evidence-provider.js";
import type { MachineObservation } from "../protocol.js";
import type { PendingOperatorRequestView } from "../operator-assistance.js";
import {
  deriveRoundObservationDelta,
  deriveTransactionId,
  parseRoundTransactionSnapshot,
  rootBranchId,
} from "../round-transaction.js";
import { effectiveOutcome } from "../round-outcome.js";
import type { CommittedRoundView } from "../committed-round.js";
import {
  deriveCommittedSubmissionView,
  deriveSubmissionReceipt,
} from "../submission-receipt.js";
import { rollbackEvidencePosture } from "../evidence-posture.js";
import type {
  RetryContext,
  RoundTransactionSnapshot,
} from "../round-transaction.js";
import { RoundDriver } from "../round-driver.js";
import {
  deriveRecoveryDirective,
  findCheckpointRef,
  validateCheckpointManifest,
} from "../recovery.js";
import {
  executeRestore,
  verifyBlobs,
  verifyBackupIndex,
  preflightRestore,
  RestoreFailure,
} from "../workspace-restore.js";
import type { RestoreResult } from "../workspace-restore.js";
import {
  FileWorkspaceCheckpointStore,
} from "../workspace-checkpoint.js";
import { runtimeWorkspacePaths, stateFileMatches, writeStateFile } from "../policy.js";
import { truncatedSectionsOf } from "../prompt-assembler.js";
import type { RoundProcessResult } from "../round-coordinator.js";
import type { PreparedRound } from "../round-driver.js";
import { getPolicy } from "../policy.js";
import {
  boundaryResolverFor,
  boundaryStoreFor,
  StorageCorruptionError,
} from "../loop-store.js";
import { encodeRoundTransactionSnapshot } from "../boundary-codec.js";
import {
  governanceRejectionAtOrAfterAttempt,
  loadCommittedHistory,
  resolveTerminalCause,
  type CommittedHistory,
} from "../history.js";
import {
  committedHistoryContext,
  loadHistoryContext,
  refreshHistoryContext,
  type HistoryContext,
  type PostWriteHistoryContext,
} from "../history-context.js";
import {
  evaluationMemoryBase,
  LOOP_MEMORY_LIMITS,
  loopMemoryEffect,
  loopMemoryStructureIssues,
  recoveryMemoryEffect,
  validateLoopMemoryPatch,
  type LoopMemoryEffect,
} from "../loop-memory.js";
import {
  heldPromptSnapshot,
  makeSubmissionHandle,
} from "./submission-handle.js";
import type { LoopStore, VaultEntry } from "../loop-store.js";
import { logEvent } from "../observability.js";
import { policyMetrics } from "../policy-metrics.js";
import { SessionLeaseConflictError } from "../storage.js";
import type { SessionSaveOptions, SessionStateStore } from "../storage.js";
import { leaseTokenOf, LeaseFenceError } from "../lease.js";
import {
  buildEnforcementRejectedEvent,
  type GovernanceAppendResult,
} from "../governance-events.js";
import { deriveFindingId } from "../token-utils.js";
import { GOVERNANCE_EVENT_SCHEMA_VERSION } from "../protocol.js";
import { findOperatorRequestById } from "../operator-assistance.js";
import { isRecord, normalizeText } from "../token-utils.js";
import { ProjectionCoverageError } from "../prompt-coverage.js";
import { RETRY_CLEAN_CONTEXT_ATTEMPT } from "../context-boundary.js";
import { CompileFailureError, GovernanceWriteError, LegacyHistoryError } from "../errors.js";
import { renderResultFacts, type ResultFacts } from "../result-facts.js";
import {
  OperationInterruptedError,
  type OperationHooks,
} from "../operation.js";

// ── Types ──────────────────────────────────────────────────────────────────

/** M3: parse a persisted skipped-file fingerprint map (string → string).
 *  Lenient by design — v3.8.3 reuses it for the entrypoint trust baseline,
 *  where a corrupt or absent entry must degrade to "no baseline for that
 *  file", never fail the round that would carry it. */
function parseFingerprintMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [file, fp] of Object.entries(value)) {
    if (typeof fp === "string") out[file] = fp;
  }
  return out;
}

/** Parse the session's operator-acceptance cursor leniently. A corrupt copy
 *  degrades to the committed root transaction; it never invents criteria.
 *  Exported for `doctor`, which resolves a loop's acceptance the same way. */
export function parseOperatorAcceptance(value: unknown): OperatorAcceptance | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.task !== "string" ||
      !Array.isArray(value.success_criteria) ||
      !value.success_criteria.every((item) => typeof item === "string") ||
      !Array.isArray(value.hard_constraints) ||
      !value.hard_constraints.every((item) => typeof item === "string")) {
    return undefined;
  }
  // v4.1.1: the Operator bindings travel with the immutable acceptance (as
  // declaration metadata); a malformed shape is not decoded into a partial
  // acceptance.
  const bindings = value.criterion_bindings;
  if (bindings !== undefined &&
      (!Array.isArray(bindings) ||
        !bindings.every((binding) =>
          isRecord(binding) &&
          typeof binding.criterion === "string" &&
          Array.isArray(binding.verify_with) &&
          binding.verify_with.every((item) => typeof item === "string")))) {
    return undefined;
  }
  // Built from the known fields only: a key this version does not define
  // never rides the cursor into a later compile or save.
  return {
    task: value.task,
    success_criteria: [...value.success_criteria as string[]],
    hard_constraints: [...value.hard_constraints as string[]],
    ...(bindings !== undefined
      ? {
          criterion_bindings: (bindings as Array<{
            criterion: string;
            verify_with: string[];
          }>).map((binding) => ({
            criterion: binding.criterion,
            verify_with: [...binding.verify_with],
          })),
        }
      : {}),
  };
}

export interface McpSession {
  /** v4.0.4: a LIVE key inside this process. It is persisted and rebuilt by
   *  `loopforge_resume`/`autoResumeAll`, but it is not the durable identity:
   *  relationships and recovery use `loopId`. */
  sessionId: string;
  /** The one durable loop identity. */
  loopId: string;
  /** The compile-time task text; the immutable operator objective is a
   *  separate committed fact (`OperatorAcceptance`). */
  task: string;
  engine: LoopForgeEngine;
  currentRound: number;
  maxRounds: number;
  status: "running" | "stopped" | "stalled" | "paused";
  createdAt: number;
  /** v4.1.5: why the session is paused. Absent on a running/stopped session;
   *  `manual` is the ordinary loopforge_pause. An operator-assistance pause
   *  also names the pending request below. */
  pauseReason?: "manual" | "operator_assistance";
  /** v4.1.5: the open operator request this paused session is waiting on. A
   *  reference only; the assistance record owns the question/response. */
  pendingOperatorRequestId?: string;
  /** v3.8.3: the trusted round-start fingerprint of every enabled command's
   *  entrypoint files, captured when the CURRENT in-flight round was prepared.
   *
   *  In-flight only: it never enters committed round history. It exists so the
   *  entrypoint check can be absolute (current content vs round-start content)
   *  rather than relative to a git delta that a gitignored entrypoint never
   *  appears in and a re-derived baseline could launder. Absent means the
   *  round runs without that arm — never a lost round. */
  entrypointTrust?: Record<string, string>;
  /** v3.9.7: operator-owned immutable acceptance, carried as a session cursor
   *  so a recovery that clears the held snapshot cannot lose it. The root
   *  committed round-1 transaction remains the authority. */
  operatorAcceptance?: OperatorAcceptance;
  /** Schema-versioned transaction for the prompt currently held by the agent. */
  roundSnapshot?: RoundTransactionSnapshot;
  /** The owner+epoch this live session may use to mutate the Vault. Absent
   *  only for custom stores without lease support. */
  leaseToken?: import("../lease.js").LeaseToken;
  /** v4.1.0: process-local control fact. Set synchronously by the control
   *  lane; never persisted and never read as history. */
  pendingControl?: "pause" | "stop" | "lease_lost";
  /** v4.1.0: once-guard for terminal sink notifications. A stop race must not
   *  notify the same terminal decision twice. */
  terminalNotified?: boolean;
}

/** v4.1.0: one in-flight mutation's control surface. The scheduling state
 *  lives in SessionManager; the lifecycle only reads and guards with it. */
export interface OperationContext extends OperationHooks {
  readonly operationId: string;
  /** The persisted session status when this operation started. Saves pass it
   *  to the durable control fence. */
  readonly expectedStatus?: McpSession["status"];
  /** The session-aware arm of `guard`: registry identity, status and lease. */
  guardSession(session: McpSession): void;
  /** Marks executeRestore's destructive region: the control lane may request
   *  a stop, but must let the bounded restore finish first. */
  beginCriticalSection(): void;
  endCriticalSection(): void;
  /** The control intent that superseded this generation, if any. */
  controlIntent(): "pause" | "stop" | "lease_lost" | null;
}

export interface McpSessionSummary {
  sessionId: string;
  loopId: string;
  round: number;
  status: "running" | "stopped" | "stalled" | "paused";
}

export interface StartInput {
  task: string;
  loopId?: string;
  maxRounds?: number;
  constraints?: string[];
  /** v3.9.4: initial local requirements, each becoming a stable `cr-*` anchor
   *  in the objective. Omit to keep the default criterion. */
  criteria?: string[];
  /** v4.1.1: the Operator's optional machine checks for criteria. Immutable
   *  for the loop; validated against the success criteria and configured
   *  after-capable commands at start. */
  criterionBindings?: Array<{ criterion: string; verifyWith: string[] }>;
}

/** v4.0.5: the host's invocation-level input. It is carried into ONE prompt
 *  compilation/artifact and never stored as loop task, acceptance or history.
 *  The host owns cross-process persistence. */
export interface InvocationInputs {
  /** Trimmed, non-empty. An empty/whitespace value is `invalid_argument`. */
  currentUserInstruction?: string;
}

/** v4.0.5: resume/unpause transport input. `invocationLost` is the host's
 *  declaration that the original in-context retry invocation is gone; it is
 *  never persisted and only changes the context reason of the SAME attempt. */
export interface ResumeInputs extends InvocationInputs {
  invocationLost?: boolean;
}

/** v4.0.5: a structural defect in invocation input. The MCP handlers map this
 *  to `invalid_argument`; it is never a policy or round defect. */
export class InvocationInputError extends Error {
  readonly code = "invalid_argument";
}

/** v4.0.5: normalize the invocation instruction at the transport boundary.
 *  `undefined`/absent stays absent ("not provided"); non-string or
 *  empty/whitespace is a structural defect. The trimmed text is stored
 *  verbatim — no case folding, no internal-whitespace folding. */
export function normalizeCurrentUserInstruction(
  raw: unknown,
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new InvocationInputError(
      "currentUserInstruction must be a non-empty string",
    );
  }
  const text = raw.trim();
  if (text.length === 0) {
    throw new InvocationInputError(
      "currentUserInstruction must be a non-empty string",
    );
  }
  return text;
}

/** v4.0.5: normalize a whole transport input bundle before any state is read
 *  or mutated. */
export function normalizeInvocationInputs<T extends InvocationInputs>(
  inputs?: T,
): T | undefined {
  if (!inputs) return undefined;
  const instruction = normalizeCurrentUserInstruction(
    inputs.currentUserInstruction,
  );
  if (instruction === undefined && inputs.currentUserInstruction === undefined) {
    return inputs;
  }
  return { ...inputs, currentUserInstruction: instruction } as T;
}

/** v3.9.4: a structural defect in the start criteria argument. The MCP
 *  handler maps this to `invalid_argument`; it is never a policy defect. */
export class StartCriteriaError extends Error {
  details?: Record<string, unknown>;
  readonly code = "invalid_argument";
}

/** v3.9.4: normalize initial criteria at the start boundary.
 *
 *  - a non-array / non-string element is a structural defect (throws);
 *  - empty text is dropped with a warning;
 *  - duplicate normalized-exact text keeps the first spelling, with a
 *    warning (the stable id derivation would otherwise produce two entries
 *    with one `cr-*` id);
 *  - over `policy.evolution.max_start_criteria` is rejected before start;
 *  - an empty result is the caller's signal to keep the default criterion. */
export function normalizeStartCriteria(raw: unknown): {
  criteria: string[];
  warnings: string[];
} {
  if (raw === undefined) return { criteria: [], warnings: [] };
  if (!Array.isArray(raw)) {
    throw new StartCriteriaError("criteria must be an array of non-empty strings");
  }
  const values: string[] = [];
  let empty = 0;
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw new StartCriteriaError("criteria entries must be strings");
    }
    const text = entry.trim();
    if (!text) {
      empty++;
      continue;
    }
    values.push(text);
  }
  const warnings: string[] = [];
  if (empty > 0) {
    warnings.push(`start_criteria_empty: dropped ${empty} empty criteria`);
  }
  const seen = new Set<string>();
  const unique: string[] = [];
  let duplicates = 0;
  for (const text of values) {
    const key = normalizeText(text);
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    unique.push(text);
  }
  if (duplicates > 0) {
    warnings.push(
      `start_criteria_duplicate: dropped ${duplicates} duplicate criteria`,
    );
  }
  const cap = Math.max(0, getPolicy().evolution.max_start_criteria);
  if (unique.length > cap) {
    const error = new StartCriteriaError(
      "Received " + unique.length + " distinct criteria. Increase max_start_criteria (currently " +
      cap + ") to at least " + unique.length + " or revise the list.");
    error.details = { field: "criteria", reason: "max_start_criteria_exceeded", actual: unique.length, limit: cap };
    throw error;
  }
  return { criteria: unique, warnings };
}

/** v4.0.4: the terminal reason a manual `loopforge_stop` reports to the
 *  terminal sink and in its response. It is never persisted as a committed
 *  round fact, so status/resume after a restart still report "no committed
 *  terminal reason". One constant keeps the response and the sink aligned. */
export const MANUAL_STOP_REASON = "cancelled" as const;

/** v4.1.4: the dream block on a dream response. The three legal outcomes
 *  (applied, no_effect, refused) are distinguishable without inspecting the
 *  error envelope: `applied` plus `reason`. */
export interface DreamOutcome {
  applied: boolean;
  reason: string;
  memory: LoopMemoryEffect | null;
  dreams_this_round: number;
  /** v4.1.7: the response mode actually used. Only an explicit `effect`
   *  request whose five safety conditions hold returns "effect". */
  delivery?: DreamDelivery;
  /** Why a requested `effect` was delivered as `full`. */
  delivery_fallback?:
    | "held_prompt_changed"
    | "action_surface_changed"
    | "state_file_unavailable"
    | "operator_assistance_reference";
  /** The full state hash of the prompt this response describes. */
  stateHash?: string;
  /** The held attempt the dream belongs to. */
  attempt?: number;
}

/** v4.1.4: a dream that passed every read-only check and will change Loop
 *  Memory: the normalized patch and its effect on the held round's baseline. */
export interface DreamPlan {
  kind: "apply";
  patch: LoopMemoryPatch;
  effect: LoopMemoryEffect;
}

/** The ONE retry sentence for a malformed or over-limit dream patch. */
const DREAM_INVALID_PATCH_DETAIL =
  "The dream's memory_patch is malformed or over its limits. Fix the " +
  "entries and retry the same submissionHandle.";

/** v4.1.4: the ONE statement of the exits from an attempt whose rejection is
 *  committed but whose retry state was never saved. Both exits are real
 *  paths: a recovery directive is not refused for a decided attempt, and
 *  `loopforge_stop` ends the loop. */
function governanceRecoveryExits(hasHandle: boolean): string {
  return "Its retry state was not saved before the process stopped, so the " +
    "attempt cannot be resubmitted. To continue, " +
    (hasHandle
      ? "submit a recovery directive with this submissionHandle " +
        "(loopforge_next with recovery), or "
      : "") +
    "end the loop with loopforge_stop.";
}

export interface AdvanceResult {
  sessionId: string;
  /** Durable loop identity, returned with the held prompt so a restarted
   *  agent can call `loopforge_resume` without reconstructing IDs. Absent on
   *  results that have no session (for example a missing-handle refusal). */
  loopId?: string;
  /** On a continue result this is the NEXT round being prepared; the
   *  `agentOutcome` field and the receipt describe the round that was just
   *  submitted. Use `submission_receipt.round_id` as the authoritative
   *  identity of the submitted round. */
  round: number;
  /** v4.0.0: the ONE transport anchor for the held attempt. Derived from the
   *  persisted snapshot; never persisted itself. Absent on terminal results. */
  submissionHandle?: SubmissionHandle;
  /** v3.9.7: the held transaction's before-image + mid savepoints. */
  checkpoints?: CheckpointRef[];
  /** v3.9.7: explicit fact when the automatic before-image failed. */
  beforeCheckpointError?: { code: string; detail: string };
  prompt: string | null;
  /** v4.0.4: LoopForge's terminal reason. ONLY a `StopReason` — session
   *  state, handle/payload/session errors are reported through
   *  `sessionStatus`/`submissionError` and never masquerade as a stop reason. */
  stopReason?: StopReason;
  /** v4.0.4: the live session's status when the result is not a loop terminal
   *  reason. `paused`/`stopped`/`stalled` describe the SESSION, not a
   *  `StopReason`; `running` is present only where the caller needs the
   *  distinction. */
  sessionStatus?: "running" | "stopped" | "paused" | "stalled";
  /** v4.1.5: why a paused session is paused. */
  pauseReason?: "manual" | "operator_assistance";
  /** v4.1.5: the open operator request a paused session is waiting on. */
  pendingOperatorRequest?: PendingOperatorRequestView;
  /** v2.0.1: Human-readable context for why the loop stopped.
   *  Provides facts the agent can use to decide its next action,
   *  without LoopForge prescribing a specific behavior. */
  stopDetail?: string;
  level?: string;
  /** v4.0.2: the context boundary of the delivered prompt. Projected from the
   *  PromptArtifact, never re-derived by the lifecycle. Absent when this
   *  result carries no prompt. */
  contextMode?: PromptContextMode;
  contextReason?: PromptContextReason;
  /** The field-meaning table id this prompt was built against. */
  guidanceId?: string;
  /** v4.0.6: the Agent-declared outcome of the round this result is about. */
  agentOutcome?: RoundOutcome | null;
  /** v4.0.4: the Agent's declared should_continue of the same round. */
  agentShouldContinue?: boolean;
  warnings?: string[];
  /** v1.13: Enforcement action for this round. accept/reject/recovery.
   *  When "reject", the prompt contains a rejection notice and the agent
   *  must redo the same round. Round counter does NOT increment. */
  enforcementAction?: "accept" | "reject" | "recovery";
  /** v4.0.3: the ONE evidence posture of the round this result is about.
   *  Accepted rounds carry the persisted posture; a rejection carries its
   *  transient copy. Never a verdict about the agent's work quality. */
  evidencePosture?: EvidencePosture;
  /** v1.13: When enforcementAction is "reject", the reason why the round was
   *  rejected. */
  enforcementReason?: string;
  /** v3.9.7: the committed rollback directive facts and the verified restore
   *  that produced the redo prompt. The Agent does not restore the workspace;
   *  LoopForge already did. */
  recovery?: {
    backup?: import("../protocol.js").RecoveryBackupRef;
    transaction_id?: string;
    reason: string;
    target_checkpoint_id: string;
    redo_round: number;
    restore: {
      status: "verified";
      head?: string;
      previous_head?: string;
      safety_ref?: string;
      files_written: number;
      files_deleted: number;
      verified_at: number;
    };
  };
  /** v4.1.4: dreams the held round had recorded when a recovery abandoned it.
   *  A recovery patch is upsert-only, so those operations cannot be carried
   *  into the rollback document; this is the honest count. */
  discardedDreams?: number;
  /** v4.1.4: the outcome of one `loopforge_dream` call. `applied` is true only
   *  when the held snapshot was recompiled, saved and a new handle returned. */
  dream?: DreamOutcome;
  /** v3.8.1: set when the RUNTIME refused the submission before touching any
   *  state — the same `ToolErrorCode` as `stopReason`, plus the structured
   *  details a transport maps onto its error envelope. Produced by
   *  `validateSubmission` in submission-boundary.ts, which SessionManager
   *  runs before its queue and lease heartbeat. */
  submissionError?: {
    code:
      | "evaluation_invalid"
      | "invalid_argument"
      | "session_not_found"
      | "submission_handle_required"
      | "submission_handle_mismatch"
      | "recovery_invalid"
      | "recovery_disabled"
      | "recovery_unavailable"
      | "checkpoint_invalid"
      | "checkpoint_unavailable"
      | "checkpoint_failed"
      | "checkpoint_limit"
      | "restore_failed"
      | "restore_pending"
      | "assistance_invalid"
      | "assistance_pending"
      | "assistance_request_mismatch"
      | "assistance_not_pending"
      | "assistance_already_answered"
      | "assistance_response_conflict"
      | "assistance_limit"
      | "assistance_unavailable"
      /** v4.0.4: another live process owns the session lease; this is a
       *  session error, not a loop terminal reason. */
      | "lease_conflict"
      /** v4.0.9: the committed governance projection cannot be read safely. */
      | "projection_incomplete"
      | "governance_write_failed"
      | "governance_attempt_already_decided"
      | "loop_already_terminal"
      /** v4.1.4: a dream's patch, cap, compile or save refused it. */
      | "dream_invalid"
      /** The held round already committed; resume reconciles. */
      | "round_already_committed";
    details: Record<string, unknown>;
  };
  /** v3.9.4: a prompt-projection code defect. This is NOT a submission
   *  refusal (the round may already be committed); the next prompt was not
   *  delivered and the session is stalled. The MCP envelope maps it to the
   *  `projection_incomplete` error code. */
  projectionError?: {
    code: "projection_incomplete";
    details: Record<string, unknown>;
  };
  /** v3.9.1: what this submission actually did. Returned by loopforge_next
   *  only; rebuilt from the transaction on a lost-response replay. */
  submission_receipt?: SubmissionReceipt;
}

/** v3.9.1: the facts every disposition builder needs to derive a receipt. */
interface ReceiptBase {
  snapshot: RoundTransactionSnapshot;
  selfEval: SelfEvaluation;
  pr: RoundProcessResult;
  actualEvidence: MachineObservation[];
  diagnostics: SubmissionDiagnostic[];
  submittedFields: string[];
  /** The directive that made this submission a redo checkpoint. Captured
   *  BEFORE the commit: once the child round commits it is no longer pending. */
  recoveryDirective: RecoveryDirective | null;
  replayed: boolean;
  /** v4.1.4: the held round's dream count captured BEFORE the commit, so a
   *  recovery can report how many dreams it abandoned. */
  discardedDreams?: number;
}

/** v4.1.7: the facts a prepared prompt must carry so its derived state file
 *  can be published after the authoritative save (and replaced inline when
 *  publication fails). */
export interface StateFilePrepared {
  prompt: string;
  level: string;
  snapshot: RoundTransactionSnapshot;
  warnings: string[];
  stateFileContent?: string;
  entrypointTrust?: Record<string, string>;
  compileResponse?: LoopCompileResponse | null;
  artifact?: PromptArtifact;
}

/** Narrow view of the session registry the lifecycle may touch. The owning
 *  SessionManager implements this over its private Map, so the lifecycle
 *  never holds or mutates registry state directly. */
export interface SessionRegistry {
  get(sessionId: string): McpSession | undefined;
  values(): Iterable<McpSession>;
  upsert(session: McpSession): void;
  /** v4.1.0: finish a manual stop that was deferred until a destructive
   *  restore settled. The owner (SessionManager) owns lease claims, the
   *  cancelled governance event and registry removal. */
  finalizeDeferredStop(session: McpSession): boolean;
}

export interface RoundLifecycleDeps {
  store: LoopStore;
  sessionStore: SessionStateStore | undefined;
  registry: SessionRegistry;
  terminalSinks: Set<LoopTerminalSink>;
  /** Stable process-local owner token used for cross-process session leases. */
  ownerId: string;
  /** Session lease duration; stamped into saved session entries. */
  leaseMs: number;
  /** v3.9.7: per-loop checkpoint store. Absent disables automatic
   *  before-images (the round still runs with an explicit error fact). */
  checkpointStoreFor?: (loopId: string) => FileWorkspaceCheckpointStore | undefined;
}

// ── Helpers ────────────────────────────────────────────────────────────────

export function buildLoopRequest(
  session: McpSession,
  /** v4.0.5: the host's explicit invocation input for THIS compile. */
  inputs?: InvocationInputs,
  /** v4.1.0: compile for a round the session has not published yet. The
   *  caller publishes the cursor and snapshot atomically after the compile. */
  roundOverride?: number,
): LoopCompileRequest {
  const currentRound = roundOverride ?? session.currentRound;
  // The request carries CURRENT-ROUND context only. Every previous-round
  // fact is read from the Vault's committed rounds by the compiler, so live,
  // resume, unpause and recovery compiles cannot disagree about the same
  // history. `attempt` is restored only while the held snapshot belongs to
  // the current round; entering the next round resets it to 1.
  const held = session.roundSnapshot?.round === currentRound
    ? session.roundSnapshot
    : undefined;
  // v4.0.3: a held retry carries its attempt/notice/findings/posture even
  // after a process restart or a failed retry compile.
  const retry = held?.retryContext;
  const heldAttempt = retry?.attempt ?? held?.attempt ?? 1;
  const acceptance =
    session.operatorAcceptance ?? session.roundSnapshot?.operatorAcceptance;
  return {
    loop_id: session.loopId,
    round: currentRound,
    task: session.task,
    // Round 1 has no committed acceptance to read from history; the session
    // cursor is the bootstrap. Later rounds read the committed copy.
    loop_objective: currentRound === 1 && acceptance
      ? makeLoopObjective({
          objective: acceptance.task,
          success_criteria: [...acceptance.success_criteria],
          hard_constraints: [...acceptance.hard_constraints],
          created_at_round: 1,
          loop_id: session.loopId,
        })
      : null,
    constraints_from_plan: [],
    max_rounds: session.maxRounds,
    verification_flags: retry ? [...retry.verificationFlags] : [],
    attempt: heldAttempt,
    rejection_notice: retry?.rejectionNotice ?? "",
    ...(retry ? { retry_evidence_posture: retry.evidencePosture } : {}),
    // v4.1.5: the held round's answered operator exchanges ride every compile
    // of that round. A respond/recovery compile adds the pending request id
    // explicitly; the compiler appends it to this array.
    ...((held?.operatorAssistanceRequestIds ?? []).length > 0
      ? {
          operator_assistance_request_ids: [
            ...(held!.operatorAssistanceRequestIds ?? []),
          ],
        }
      : {}),
    // v4.0.5: invocation input only. It never replaces `task`; the compiler
    // and assembler project it into the current prompt/state/artifact.
    ...(inputs?.currentUserInstruction !== undefined
      ? { current_user_instruction: inputs.currentUserInstruction }
      : {}),
  };
}

/** v4.1.5: a persisted pause reason is a closed enum. An unknown value is a
 *  storage defect, not a silent "manual" pause. */
function parsePauseReason(value: unknown): McpSession["pauseReason"] | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === "manual" || value === "operator_assistance") return value;
  throw new StorageCorruptionError(
    "invalid_format",
    `session pause_reason has an unexpected value: ${String(value)}`,
  );
}

function parsePendingOperatorRequestId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && value.length > 0) return value;
  throw new StorageCorruptionError(
    "invalid_format",
    "session pending_operator_request must be a non-empty string or null",
  );
}

// ── RoundLifecycle ─────────────────────────────────────────────────────────

export class RoundLifecycle {
  private readonly store: LoopStore;
  private readonly sessionStore: SessionStateStore | undefined;
  private readonly registry: SessionRegistry;
  private readonly terminalSinks: Set<LoopTerminalSink>;
  private readonly ownerId: string;
  private readonly leaseMs: number;
  private readonly checkpointStoreFor:
    | ((loopId: string) => FileWorkspaceCheckpointStore | undefined)
    | undefined;
  /** v4.1.0: terminal notifications still in flight, flushed by shutdown. */
  private readonly pendingTerminalNotifications = new Set<Promise<void>>();

  constructor(deps: RoundLifecycleDeps) {
    this.checkpointStoreFor = deps.checkpointStoreFor;
    this.store = deps.store;
    this.sessionStore = deps.sessionStore;
    this.registry = deps.registry;
    this.terminalSinks = deps.terminalSinks;
    this.ownerId = deps.ownerId;
    this.leaseMs = deps.leaseMs;
  }

  /** v3.9.7: the one RoundDriver construction site. Every prepare must carry
   *  the per-loop checkpoint store, or no round can produce a before-image. */
  private driver(engine: LoopForgeEngine, loopId: string): RoundDriver {
    return new RoundDriver(
      engine,
      this.store,
      this.checkpointStoreFor?.(loopId),
    );
  }

  /** The ONE runtime governance writer. The event store owns idempotency and
   *  terminal exclusivity; this method only supplies the session fence. */
  private appendGovernance(
    session: McpSession,
    event: import("../protocol.js").GovernanceEvent,
  ): GovernanceAppendResult {
    return this.store.appendGovernanceEvent({
      schemaVersion: GOVERNANCE_EVENT_SCHEMA_VERSION,
      loopId: session.loopId,
      event,
    }, { fence: this.requireLease(session) });
  }

  private requireLease(session: McpSession): import("../lease.js").LeaseToken {
    if (!session.leaseToken) {
      throw new GovernanceWriteError(
        "governance_write_failed",
        "The session has no active lease; resume it before committing a decision.",
      );
    }
    return session.leaseToken;
  }

  private governanceFindingIds(flags: ReadonlyArray<VerificationFlag>): string[] {
    return flags.map((flag) => deriveFindingId({
      check: flag.check,
      field: flag.field,
      ...(flag.ref !== undefined ? { ref: flag.ref } : {}),
    }));
  }

  /** Read-only governance gate for resume/unpause. An unsupported document or
   *  a self-contradictory event log must never be resumed silently. */
  private governanceGuard(
    session: McpSession,
    context?: HistoryContext,
  ): AdvanceResult | null {
    const history = context?.history ??
      loadCommittedHistory(this.store, session.loopId);
    // v4.1.0: a committed terminal decision is authoritative even when the
    // resume request was already queued behind the operation that wrote it.
    if (history.governance.valid && history.governance.terminal) {
      return {
        ...this.stoppedLoopResult(
          session.loopId,
          history.governance.terminal.round,
          context,
        ),
        sessionId: session.sessionId,
      };
    }
    if (history.governance.valid) return null;
    return {
      sessionId: session.sessionId,
      round: session.currentRound,
      prompt: null,
      sessionStatus: "stalled",
      stopDetail:
        "The governance projection is incomplete; resume is blocked. " +
        (history.governance.invalidReason ?? "unsupported governance state."),
      submissionError: {
        code: "projection_incomplete",
        details: {
          reason_code: "governance_projection_incomplete",
          detail: history.governance.invalidReason ?? "unsupported governance state",
        },
      },
    };
  }

  /** v3.9.1: the before facts of the round being submitted, from the SAME
   *  history window the compile uses. Works on a replay too: rounds below the
   *  logical round exclude the round itself. */
  private beforeFactsFor(
    session: McpSession,
    loaded?: CommittedHistory,
  ): {
    recoveryDirective: RecoveryDirective | null;
  } {
    const history = loaded ?? loadCommittedHistory(this.store, session.loopId);
    const pending = history.pendingDirective?.recovery?.target.redo_round ===
        session.currentRound
      ? history.pendingDirective
      : null;
    return {
      // Captured before the transaction commits. A redo commit consumes the
      // pending directive, so reading it afterwards would lose the fact.
      recoveryDirective: pending?.recovery ?? null,
    };
  }

  /** v3.9.1: derive this submission's receipt from the transaction and the
   *  shared read model. Never writes and never invents an applied effect. */
  private buildReceipt(
    base: ReceiptBase,
    opts: {
      disposition: SubmissionReceipt["disposition"];
      nextArtifact?: PromptArtifact | null;
      constraintsActiveAfter?: string[] | null;
      constraintsRetiredAfter?: string[] | null;
      /** v4.0.3: the verified-restore fact that produced a redo prompt. */
      restoreVerified?: boolean;
    },
    /** v4.1.0: the ONE post-write snapshot that includes this commit. */
    context?: PostWriteHistoryContext,
  ): SubmissionReceipt {
    const history = context?.history ??
      loadCommittedHistory(this.store, base.snapshot.loopId);
    const committed =
      opts.disposition === "accepted" || opts.disposition === "stopped";
    const roundDeltas = deriveRoundObservationDelta(
      base.snapshot.beforeEvidence,
      base.actualEvidence,
    );
    // The pre-commit capture is authoritative. The committed-directive
    // fallback covers a replayed transaction whose pending directive was
    // consumed by a commit this process never observed.
    const recoveryDirective = base.recoveryDirective ??
      (base.snapshot.kind === "rollback"
        ? null
        : [...history.directives].reverse().find((item) =>
            item.recovery !== null && item.recovery !== undefined &&
            item.recovery.target.redo_round === base.snapshot.round &&
            item.recovery.transaction_id === base.snapshot.branchId,
          )?.recovery ?? null);
    // v4.1.1: the memory effect is the committed patch's real change against
    // the entry set it was validated with. A recovery commits its directive's
    // patch against the recovery base; non-committing dispositions have no
    // effect.
    // v4.1.4 (P2): the held round's committed dreams are part of that base.
    // This receipt runs AFTER the session save, so a throw here would make
    // the committed round permanently unreadable.
    const memoryEffect = committed
      ? loopMemoryEffect(
          evaluationMemoryBase(
            history, base.snapshot.round, base.snapshot.dreams),
          base.selfEval.memory_patch,
        )
      : opts.disposition === "recovery" && base.pr.recovery
        ? recoveryMemoryEffect(history, base.pr.recovery)
        : null;
    return deriveSubmissionReceipt({
      snapshot: base.snapshot,
      selfEval: base.selfEval,
      pr: base.pr,
      disposition: opts.disposition,
      diagnostics: base.diagnostics,
      submittedFields: base.submittedFields,
      recoveryDirective,
      memoryEffect,
      ...(opts.restoreVerified !== undefined
        ? { recoveryRestoreVerified: opts.restoreVerified }
        : {}),
      facts: {
        constraintsActiveAfter: opts.constraintsActiveAfter ?? null,
        constraintsRetiredAfter: opts.constraintsRetiredAfter ?? null,
      },
      nextArtifact: opts.nextArtifact ?? null,
      evidenceDeltas: roundDeltas,
    });
  }

  /** Persist session state to vault for cross-process recovery.
   *  The filtered vault and replacement entry are written once under the
   *  backend lock, so recovery never observes the old two-write gap. */
  save(session: McpSession, options: Partial<SessionSaveOptions> = {}): void {
    if (!this.sessionStore) return;
    const token = session.leaseToken ?? {
      ownerId: this.ownerId,
      leaseEpoch: 0,
    };
    const sessionEntry: VaultEntry = {
        task_id: `loop:${session.loopId}:session`,
        task_type: "session_state",
        timestamp: new Date().toISOString(),
        loop_id: session.loopId,
        task: session.task,
        loop_lineage: {
          session_id: session.sessionId,
          current_round: session.currentRound,
          max_rounds: session.maxRounds,
          status: session.status,
          created_at: session.createdAt,
          // v4.1.5: why the session is paused and which operator request it is
          // waiting on. References only; the assistance record owns the body.
          pause_reason: session.pauseReason ?? null,
          pending_operator_request: session.pendingOperatorRequestId ?? null,
          // v4.0.9: the enforcement streak is derived from committed
          // governance events; it is never persisted on the session document.
          // v3.8.3: the in-flight entrypoint trust baseline. Read back
          // leniently (parseFingerprintMap) so a corrupt or absent value
          // degrades to "no absolute arm" instead of costing the round.
          entrypoint_trust: session.entrypointTrust ?? null,
          // v3.9.7: the operator-owned immutable acceptance cursor. The root
          // committed round-1 transaction remains the authority.
          operator_acceptance: session.operatorAcceptance ?? null,
          // v1.19: durable round transaction state. v4.1.0: boundaries are
          // written as immutable objects and the document carries only refs;
          // the in-memory snapshot keeps its fingerprint maps.
          round_snapshot: session.roundSnapshot
            ? encodeRoundTransactionSnapshot(
                session.roundSnapshot,
                (object) => this.store.putBoundary(session.loopId, object),
              )
            : null,
          // v1.20: cross-process single-owner lease. The create path stamps
          // the initial lease; ordinary saves preserve the store's fields.
          ...(options.expectAbsent
            ? {
                lease_owner: token.ownerId,
                lease_expires_at: Date.now() + this.leaseMs,
                lease_epoch: token.leaseEpoch,
              }
            : {}),
        },
      };
    this.sessionStore.save(sessionEntry, {
      ...options,
      expectedLease: token,
    });
    // A stopped/stalled session must not keep write authority. A MANUAL
    // pause keeps its lease so an in-flight advance can still finish (the
    // tool contract says pause never tears a commit in half); the lease is
    // released on close, stop or expiry. v4.1.5: an operator-assistance pause
    // and autoResumeAll pass releaseLease — waiting for a human holds no
    // write authority.
    if (options.releaseLease === true ||
        session.status === "stopped" || session.status === "stalled") {
      this.sessionStore.releaseLease?.(session.loopId, token);
      // v4.1.4: the in-memory token goes with the store lease. A later stop
      // or recovery re-claims the lease instead of writing with a released
      // token (which the fence rejects).
      session.leaseToken = undefined;
    }
  }

  /** v4.1.0: a mutation save carries the operation's durable control fence.
   *  Callers that have no operation (startup/offline repair) keep the plain
   *  save contract. */
  private saveWithOperation(
    session: McpSession,
    operation: OperationContext | undefined,
    options: Partial<SessionSaveOptions> = {},
  ): void {
    this.save(session, {
      ...(operation?.expectedStatus
        ? { expectedStatus: operation.expectedStatus }
        : {}),
      ...options,
    });
  }

  /** Reconstruct a McpSession from a vault session_state entry.
   *  Returns null if the entry is not "running" status.
   *  Shared by resume() and autoResumeAll(). */
  reconstructSession(
    entry: VaultEntry,
    allowPaused = false,
    /** v4.1.0: the resume request's ONE history snapshot. */
    context?: HistoryContext,
  ): McpSession | null {
    const lineage = (entry.loop_lineage ?? {}) as Record<string, unknown>;
    const status = (lineage.status as string) ?? "running";
    // v3.9.7: a persisted `stalled` recovery state MUST be resumable. It is
    // how a committed directive with an unfinished restore survives a
    // process restart; refusing it would strand the loop forever.
    if (status !== "running" && status !== "stalled" &&
        !(allowPaused && status === "paused")) {
      return null;
    }

    const loopId = entry.loop_id as string;
    const currentRound = (lineage.current_round as number) ?? 1;
    const task = (entry.task as string) ?? "";
    const maxRounds =
      (lineage.max_rounds as number) ?? getPolicy().engine.max_rounds;
    const rawSnapshot = lineage.round_snapshot;
    const parsedSnapshot = parseRoundTransactionSnapshot(
      rawSnapshot,
      boundaryResolverFor(this.store, loopId),
    );
    // v4.0.4: a held snapshot written by an unsupported schema must fail
    // closed. Silently recompiling would discard the held attempt (and, for a
    // 4.0.3 session, rewrite history this runtime cannot read).
    if (rawSnapshot !== undefined && rawSnapshot !== null && !parsedSnapshot) {
      throw new LegacyHistoryError(loopId, [currentRound]);
    }
    // Startup reconstruction is a full-verification read: every referenced
    // segment is re-read and structurally validated. A supplied context was
    // loaded by resume/unpause with the same `verify: true`.
    const history = context?.history ??
      loadCommittedHistory(this.store, loopId, { verify: true });
    // v4.0.9 crash matrix: a session document that still says "running" must
    // not revive a loop whose committed governance projection is incomplete
    // or already terminal. `resume` reports both states from committed facts;
    // autoResumeAll skips the loop instead of registering it as runnable.
    if (!history.governance.valid || history.governance.terminal) {
      return null;
    }
    // Legacy rounds are NOT history. Recompiling over them would overwrite
    // data this runtime cannot read; refuse and leave the loop read-only.
    if (history.legacyRounds.length > 0) {
      throw new LegacyHistoryError(
        loopId,
        history.legacyRounds.map((round) => round.round),
      );
    }
    const branch = history.branch;
    // The session cursor is the primary copy; the held snapshot and the
    // visible root transaction are fallbacks. Losing the operator surface
    // during a restore/restart would be unrecoverable.
    const committedAcceptance = [...branch.rounds, ...branch.directives].find(
      (view) => view.operatorAcceptance !== null,
    )?.operatorAcceptance ?? null;
    const operatorAcceptance =
      parseOperatorAcceptance(lineage.operator_acceptance) ??
      parsedSnapshot?.operatorAcceptance ??
      // v4.1.7: the committed view is frozen and shared by the decode
      // memory; the session owns a copy.
      (committedAcceptance ? structuredClone(committedAcceptance) : undefined);
    // No synthesized evaluation snapshot: a held prompt is exactly the parsed
    // session snapshot. Resume/unpause recompile from committed history.
    const roundSnapshot = parsedSnapshot ?? undefined;
    const pauseReason = parsePauseReason(lineage.pause_reason);
    const pendingOperatorRequestId =
      parsePendingOperatorRequestId(lineage.pending_operator_request);

    const engine = new LoopForgeEngine(this.store);
    return {
      sessionId: typeof lineage.session_id === "string" && lineage.session_id
        ? lineage.session_id
        : randomUUID(),
      loopId, task, engine,
      currentRound, maxRounds,
      status: status as McpSession["status"],
      createdAt: (lineage.created_at as number) ?? Date.now(),
      // v4.1.5: the durable control reason and its request reference. Both
      // are absent outside a paused operator-assistance session.
      ...(pauseReason ? { pauseReason } : {}),
      ...(pendingOperatorRequestId ? { pendingOperatorRequestId } : {}),
      // v4.0.3: an absent baseline stays absent. `{}` must not masquerade as
      // a trusted baseline (there is nothing to compare, and re-capturing it
      // from a modified workspace would launder the change).
      entrypointTrust: (() => {
        const trust = parseFingerprintMap(lineage.entrypoint_trust);
        return Object.keys(trust).length > 0 ? trust : undefined;
      })(),
      ...(operatorAcceptance ? { operatorAcceptance } : {}),
      roundSnapshot,
      ...(leaseTokenOf(lineage) ? { leaseToken: leaseTokenOf(lineage)! } : {}),
    };
  }

  /** Apply a prepared round to the session, persist, and build the result.
   *  Shared by reconcileCommittedRound, resume, and unpause — the three
   *  compile-then-persist tails were previously copy-pasted. */
  /** v3.8.3: capture the trusted entrypoint baseline for the round about to be
   *  prepared.
   *
   *  Called wherever a NEW round is installed and NEVER for a same-round
   *  retry: a retry must keep measuring against the state the round started
   *  in, or the first rejection would silently re-baseline itself. What is
   *  captured here is therefore the round's own start, taken before the agent
   *  receives the prompt.
   *
   *  Best-effort: an unreadable policy or an unresolvable command must leave
   *  the round without the absolute arm, not fail the preparation. */
  /** v4.0.3: seed the round-start entrypoint baseline. Public so the start
   *  path can seed BEFORE the first prompt is delivered; a missing baseline
   *  must never be re-derived from an already-modified workspace. */
  seedEntrypointTrust(session: McpSession): void {
    try {
      session.entrypointTrust = captureEntrypointTrust(getPolicy());
    } catch {
      session.entrypointTrust = undefined;
    }
  }

  /** v4.0.3: warnings for a resumed round whose trusted baseline is absent.
   *  The workspace may already have been modified; re-capturing it would
   *  launder the change, so the round runs with the Git-delta arm only. */
  private resumeWarnings(
    session: McpSession,
    warnings: string[] | undefined,
  ): string[] {
    const out = [...(warnings ?? [])];
    if (!session.entrypointTrust) {
      out.push(
        "entrypoint_trust_missing: no trusted round-start baseline is held; " +
        "only the Git-delta entrypoint arm runs for this resumed round.",
      );
    }
    return out;
  }

  /** v3.9.7: operator acceptance and branch identity travel with the session
   *  cursor (not only the held snapshot). Every prepare carries them forward;
   *  a recovery that clears the held snapshot must not reset the branch to
   *  root or lose the operator's acceptance surface. */
  private prepareOptions(
    session: McpSession,
    branchId?: string,
  ): { branchId?: string; operatorAcceptance?: OperatorAcceptance } {
    const acceptance = session.operatorAcceptance ?? session.roundSnapshot?.operatorAcceptance;
    const effectiveBranchId = branchId ?? session.roundSnapshot?.branchId;
    return {
      ...(effectiveBranchId ? { branchId: effectiveBranchId } : {}),
      ...(acceptance ? { operatorAcceptance: acceptance } : {}),
    };
  }

  /** Project a driver-prepared round onto the publication facts. */
  private stateFileFacts(prepared: PreparedRound): StateFilePrepared {
    return {
      prompt: prepared.prompt,
      level: prepared.level,
      snapshot: prepared.snapshot,
      warnings: [...(prepared.warnings ?? [])],
      ...(prepared.stateFileContent !== undefined
        ? { stateFileContent: prepared.stateFileContent }
        : {}),
      ...(prepared.entrypointTrust
        ? { entrypointTrust: prepared.entrypointTrust }
        : {}),
      ...(prepared.compileResponse
        ? { compileResponse: prepared.compileResponse }
        : {}),
      ...(prepared.artifact ? { artifact: prepared.artifact } : {}),
    };
  }

  /** v4.1.7: publish the derived state file AFTER the authoritative session
   *  save. A publication failure never rolls back that save: LoopForge
   *  recompiles the SAME held prompt as `state_file_unavailable` (its own
   *  fact, never Agent input), saves the inline replacement and delivers it
   *  with a warning. Never deliver a dangling reference or an unsaved
   *  replacement if this second step also fails. */
  async publishPreparedStateFile(
    session: McpSession,
    prepared: StateFilePrepared,
    operation?: OperationContext,
    history?: CommittedHistory,
  ): Promise<{ prepared: StateFilePrepared; warning?: string }> {
    if (!prepared.stateFileContent) return { prepared };
    try {
      writeStateFile(session.loopId, prepared.stateFileContent);
      return { prepared };
    } catch (error) {
      logEvent("state_file_publish_failed", {
        loopId: session.loopId,
        round: prepared.snapshot.round,
        error: String(error),
      });
    }
    const warning =
      "state_file_unavailable: the derived state file could not be published; " +
      "this prompt carries the state inline.";
    const held = prepared.snapshot;
    if (held.phase !== "prompted" || !held.promptArtifact) {
      throw new Error("State file unavailable without a held prompt. Call loopforge_resume.");
    }
    let replacement: PreparedRound;
    try {
      const instruction = held.promptArtifact.currentUserInstruction;
      const request = buildLoopRequest(
        session,
        instruction !== undefined
          ? { currentUserInstruction: instruction }
          : undefined,
      );
      request.round = held.round;
      request.attempt = held.attempt;
      request.state_file_unavailable = true;
      replacement = await this.driver(session.engine, session.loopId)
        .recompileHeld(request, held, operation, history);
    } catch (error) {
      if (error instanceof OperationInterruptedError) throw error;
      logEvent("state_file_inline_compile_failed", {
        loopId: session.loopId,
        round: held.round,
        error: String(error),
      });
      throw new Error("State file and inline recompile unavailable. Call loopforge_resume.", { cause: error });
    }
    const previousSnapshot = session.roundSnapshot;
    const previousTrust = session.entrypointTrust;
    session.roundSnapshot = replacement.snapshot;
    if (replacement.entrypointTrust) {
      session.entrypointTrust = replacement.entrypointTrust;
    }
    try {
      this.saveWithOperation(session, operation);
    } catch (error) {
      session.roundSnapshot = previousSnapshot;
      session.entrypointTrust = previousTrust;
      if (error instanceof OperationInterruptedError) throw error;
      logEvent("state_file_inline_save_failed", {
        loopId: session.loopId,
        round: held.round,
        error: String(error),
      });
      if (error instanceof SessionLeaseConflictError) throw error;
      throw new Error("Inline prompt save failed. Call loopforge_resume.", { cause: error });
    }
    return { prepared: this.stateFileFacts(replacement), warning };
  }

  private async persistPrepared(
    session: McpSession,
    prepared: StateFilePrepared & { baseline: MachineObservation[] },
    warningsOverride?: string[],
    /** v4.0.3: a resumed round must NOT re-capture its baseline from a
     *  possibly modified workspace. */
    seedTrust = true,
    /** v4.1.0: control guard around the install + save. */
    operation?: OperationContext,
    /** The request's ONE history window; the inline fallback recompile must
     *  share it or the read budget grows. */
    history?: CommittedHistory,
  ): Promise<AdvanceResult> {
    operation?.guardSession(session);
    // v4.0.5: the shared compile → save → result tail is ATOMIC. If the save
    // fails, the in-memory session must not keep the new snapshot/trust: a
    // caller would otherwise receive a handle for a prompt that was never
    // persisted. The old held snapshot and handle stay valid, and the session
    // becomes resumable.
    const previousSnapshot = session.roundSnapshot;
    const previousTrust = session.entrypointTrust;
    session.roundSnapshot = prepared.snapshot;
    if (seedTrust) {
      if (prepared.entrypointTrust) {
        session.entrypointTrust = prepared.entrypointTrust;
      } else {
        this.seedEntrypointTrust(session);
      }
    }
    try {
      this.saveWithOperation(session, operation);
    } catch (error) {
      session.roundSnapshot = previousSnapshot;
      session.entrypointTrust = previousTrust;
      if (error instanceof SessionLeaseConflictError) throw error;
      logEvent("session_save_failed", {
        loopId: session.loopId,
        round: session.currentRound,
        error: String(error),
      });
      session.status = "stalled";
      try {
        this.save(session);
      } catch {
        // The store is still unavailable; the in-memory held facts remain the
        // best available state and the next resume retries the save.
      }
      return {
        sessionId: session.sessionId,
        round: session.currentRound,
        ...this.heldHandle(session),
        ...this.transactionFacts(session),
        prompt: null,
        stopReason: "stalled",
        stopDetail:
          "The prompt was compiled but the session could not be saved: " +
          `${String(error).slice(0, 300)}. The previous held prompt and ` +
          "handle are unchanged; call loopforge_resume to retry.",
      };
    }
    // v4.1.7: the authoritative save succeeded; only NOW publish the derived
    // state file. A failed publication replaces the prompt inline and swaps
    // the handle; the save is never rolled back.
    const publication = await this.publishPreparedStateFile(
      session, prepared, operation, history);
    const effective = publication.prepared;
    policyMetrics.recordStrategy(session.loopId, effective.level);

    return {
      sessionId: session.sessionId,
      round: session.currentRound,
      ...this.heldHandle(session),
      ...this.transactionFacts(session),
      ...this.contextFacts(effective.snapshot.promptArtifact),
      prompt: effective.prompt,
      level: effective.level,
      agentOutcome: session.roundSnapshot?.result?.agentOutcome ?? null,
      // v4.0.3: the posture of the round that just committed — read from the
      // transaction's committed result, never recomputed here.
      evidencePosture: session.roundSnapshot?.result?.evidencePosture,
      warnings: [
        ...(warningsOverride ??
          session.roundSnapshot?.promptArtifact?.warnings ??
          effective.warnings),
        ...(publication.warning ? [publication.warning] : []),
      ],
    };
  }

  /** v4.0.2: the context boundary carried by a prompt-bearing result. It is
   *  a PROJECTION of the artifact that produced the prompt — never a second
   *  derivation from live session state. */
  private contextFacts(
    artifact: PromptArtifact | null | undefined,
  ): Pick<AdvanceResult, "contextMode" | "contextReason" | "guidanceId"> {
    if (!artifact) return {};
    return {
      contextMode: artifact.contextMode,
      contextReason: artifact.contextReason,
      guidanceId: artifact.guidanceId,
    };
  }

  /** v3.9.7: execution metadata attached to every held/prepared prompt. These
   *  are transport facts, never prompt governance content. v4.0.0: the anchor
   *  itself is the separate `submissionHandle`; this bundle owns only the
   *  checkpoint facts. */
  private transactionFacts(
    session: McpSession,
  ): Pick<AdvanceResult, "checkpoints" | "beforeCheckpointError"> {
    const snapshot = session.roundSnapshot;
    if (!snapshot) return {};
    const checkpoints = [
      ...(snapshot.beforeCheckpoint ? [snapshot.beforeCheckpoint] : []),
      ...(snapshot.checkpoints ?? []),
    ];
    return {
      ...(checkpoints.length > 0 ? { checkpoints } : {}),
      ...(snapshot.beforeCheckpointError
        ? {
            beforeCheckpointError: {
              code: snapshot.beforeCheckpointError.code,
              detail: snapshot.beforeCheckpointError.detail,
            },
          }
        : {}),
    };
  }

  /** v4.0.0: the transport handle for the current held snapshot, or absent. */
  private heldHandle(session: McpSession): Pick<AdvanceResult, "submissionHandle"> {
    const handle = makeSubmissionHandle(session);
    return handle ? { submissionHandle: handle } : {};
  }

  /** v4.0.0: return the exact stored prompt plus the CURRENT handle. This is
   *  the ONE path that re-delivers a prompt without compiling. It fails closed
   *  unless the full held predicate holds (phase, round, attempt, rendered
   *  prompt), so a committed/terminated/retrying snapshot can never masquerade
   *  as held. The warning is appended without mutating the artifact. Public so
   *  SessionManager can use it on its pre-queue stale-handle path. */
  heldPromptResult(
    session: McpSession,
    warning?: string,
    /** v4.1.0: when absent (the pre-queue stale-handle path), the redelivery
     *  carries the prompt/handle only — no history read, no receipt. */
    context?: HistoryContext,
  ): AdvanceResult | null {
    const snapshot = heldPromptSnapshot(session);
    const artifact = snapshot?.promptArtifact;
    if (!snapshot || !artifact) return null;
    const handle = makeSubmissionHandle(session);
    if (!handle) return null;
    const warnings = [...(artifact.warnings ?? [])];
    if (warning && !warnings.includes(warning)) warnings.push(warning);
    // v4.0.3: a held-prompt redelivery carries the most recent committed
    // receipt, so the response it missed is recoverable from history.
    const history = context?.history;
    const latestRound = history?.rounds[history.rounds.length - 1];
    const pending = history?.pendingDirective;
    const latestRecord = history && pending &&
        (!latestRound || pending.round >= latestRound.round)
      ? pending
      : latestRound;
    const receipt = history && latestRecord
      ? deriveCommittedSubmissionView(
          latestRecord, history.rounds, history.directives)
      : undefined;
    return {
      sessionId: session.sessionId,
      round: session.currentRound,
      submissionHandle: handle,
      ...this.transactionFacts(session),
      ...this.contextFacts(artifact),
      prompt: artifact.renderedPrompt,
      level: artifact.level,
      warnings,
      ...(receipt ? { submission_receipt: receipt } : {}),
    };
  }

  /** Reconcile the crash window where feedback committed but session_state
   *  still points at the old prompt. Returns null when no commit is pending.
   *  v3.7: async — the continue-after-crash branch compiles through
   *  RoundDriver.prepare (the sync prepareSync fallback was removed). */
  private async reconcileCommittedRound(
    session: McpSession,
    inputs?: InvocationInputs,
    operation?: OperationContext,
    context?: HistoryContext,
  ): Promise<AdvanceResult | null> {
    if (!session.roundSnapshot) return null;
    const recovered = this.driver(session.engine, session.loopId).recover(session.roundSnapshot);
    if (!recovered) return null;

    const pr = recovered.result;
    session.roundSnapshot = recovered.snapshot;

    if (pr.action === "stop") {
      const reason = pr.stopReason ?? "stalled";
      operation?.guardSession(session);
      session.status = reason === "stalled" ? "stalled" : "stopped";
      this.saveWithOperation(session, operation);
      void this.notifyTerminalOnce(session, reason);
      // v4.0.4: the crash-recovery stop renders the SAME three fact blocks as
      // the live path. A committed stop also carries the equivalent receipt.
      const history = context?.history ??
        loadCommittedHistory(this.store, session.loopId);
      const committedView =
        history.rounds.find((view) => view.round === recovered.snapshot.round) ?? null;
      const receipt = committedView
        ? deriveCommittedSubmissionView(
            committedView,
            history.rounds,
            history.directives,
          )
        : undefined;
      return {
        sessionId: session.sessionId,
        round: session.currentRound,
        prompt: null,
        stopReason: reason,
        sessionStatus: session.status,
        stopDetail: renderResultFacts(
          this.terminalFacts(
            pr,
            reason,
            recovered.snapshot.evaluation ?? null,
            pr.action === "stop",
          ),
          "terminal",
        ).join("\n"),
        agentOutcome: pr.agentOutcome,
        agentShouldContinue: recovered.snapshot.evaluation?.should_continue,
        ...(receipt ? { submission_receipt: receipt } : {}),
      };
    }

    if (pr.action === "recovery") {
      // Directive committed but the redo prompt was not delivered
      // (crash window). The pending-directive-first path in resume/unpause
      // performs the restore; here we only align the cursor.
      operation?.guardSession(session);
      session.currentRound = pr.recovery?.target.redo_round ?? session.currentRound;
      this.saveWithOperation(session, operation);
      // Return null — caller (resume/unpause) will restore/recompile.
      return null;
    }

    if (pr.action !== "continue") return null;
    // v2.14: only advance when the persisted counter has not already moved
    // past the committed round. Replaying must compile the NEXT round, not
    // skip it by incrementing again.
    // v4.1.0: the cursor is published only after the prepare succeeds, so a
    // concurrent status can never observe a cursor newer than the held tuple.
    const nextRound = session.currentRound <= recovered.snapshot.round
      ? recovered.snapshot.round + 1
      : session.currentRound;
    // v4.0.5: a host instruction explicitly supplied with THIS resume call
    // carries into the next round's compile. It is never inherited from an
    // older artifact here.
    const request = buildLoopRequest(session, inputs, nextRound);
    // v4.1.1: this resume reconciled a committed round whose prompt was never
    // delivered. There is no live invocation to continue, so the next round is
    // compiled as invocation recovery (a fresh boundary is never rewritten).
    request.invocation_recovery = true;
    let prepared: PreparedRound;
    try {
      prepared = await this.driver(session.engine, session.loopId).prepare(
        request,
        session.loopId,
        nextRound,
        {
          ...this.prepareOptions(session),
          operation,
          ...(context ? { history: context.history } : {}),
        },
      );
    } catch (error) {
      if (error instanceof OperationInterruptedError) throw error;
      if (error instanceof ProjectionCoverageError) {
        session.currentRound = nextRound;
        return this.stalledAfterCommit(
          session.sessionId, session, error.message,
          { code: "projection_incomplete", details: { coverage: error.coverage } },
          operation,
        );
      }
      if (error instanceof CompileFailureError) {
        session.currentRound = nextRound;
        return this.stalledAfterCommit(
          session.sessionId, session,
          `The committed round is held, but the next prompt could not be compiled: ${error.message}. Call loopforge_resume to retry.`,
          undefined,
          operation,
        );
      }
      throw error;
    }
    operation?.guardSession(session);
    session.currentRound = nextRound;
    return this.persistPrepared(
      session,
      {
        prompt: prepared.prompt,
        level: prepared.level,
        baseline: prepared.evidenceBaseline,
        ...(prepared.entrypointTrust
          ? { entrypointTrust: prepared.entrypointTrust }
          : {}),
        snapshot: prepared.snapshot,
        stateFileContent: prepared.stateFileContent,
        warnings: prepared.warnings ?? [],
      },
      undefined,
      true,
      operation,
      context?.history,
    );
  }

  /** v3.9.7: a committed directive with no verified redo snapshot must be
   *  completed BEFORE any ordinary compile/held-prompt path. The restore and
   *  redo prepare are idempotent; a verified held redo prompt is returned
   *  without re-checking the workspace (the Agent may already have worked). */
  private async completePendingRecovery(
    session: McpSession,
    inputs?: InvocationInputs,
    operation?: OperationContext,
    context?: HistoryContext,
  ): Promise<AdvanceResult | null> {
    const pending = (context?.history ??
      loadCommittedHistory(this.store, session.loopId)).pendingDirective;
    if (!pending?.recovery) return null;
    const directive = pending.recovery;
    const verified =
      session.roundSnapshot?.restore?.directiveTransactionId ===
        directive.transaction_id &&
      session.roundSnapshot.round === directive.target.redo_round;
    if (verified) {
      // v4.0.5: the verified redo prompt goes through the SAME held-prompt
      // entry as every other resume/unpause path, so a new instruction is
      // never silently dropped on this branch.
      return this.heldPromptWithInputs(session, inputs, operation, context);
    }
    operation?.guardSession(session);
    session.currentRound = directive.target.redo_round;
    session.roundSnapshot = undefined;
    session.status = "running";
    const pr: RoundProcessResult = {
      action: "recovery",
      reason: directive.reason,
      recovery: directive,
      agentOutcome: null,
      evidencePosture: rollbackEvidencePosture(directive.target.redo_round),
    };
    // The receipt base is the committed directive's own snapshot, not a
    // freshly synthesized empty transaction. It is readable history (the
    // legacy guard already ran) and carries the operator acceptance the
    // recovery preserved.
    const source = pending.sourceEntry as Record<string, unknown>;
    const lineage = isRecord(source.loop_lineage) ? source.loop_lineage : {};
    const transaction = isRecord(lineage.round_transaction)
      ? lineage.round_transaction
      : {};
    const parsed = parseRoundTransactionSnapshot(
      transaction.snapshot,
      boundaryResolverFor(this.store, session.loopId),
    );
    // v4.1.7: the committed directive entry is frozen; the restore/receipt
    // path owns a copy.
    const snapshot = parsed ? structuredClone(parsed) : null;
    if (!snapshot) {
      session.status = "stalled";
      this.saveWithOperation(session, operation);
      return {
        sessionId: session.sessionId,
        round: session.currentRound,
        prompt: null,
        stopReason: "stalled",
        stopDetail:
          "The committed rollback directive is unreadable; its history must be repaired before the restore can continue.",
      };
    }
    return this.buildRecoveryResult(session.sessionId, session, pr, {
      snapshot,
      selfEval: {
        outcome: "failed",
        output_summary: "",
        should_continue: true,
        memory_patch: { upsert: [], remove: [] },
      },
      pr,
      actualEvidence: [],
      diagnostics: [],
      submittedFields: [],
      recoveryDirective: directive,
      replayed: true,
    }, inputs, operation,
    context ? committedHistoryContext(context) : undefined);
  }

  /** v4.0.5: the zero-side-effect refusal for a cold handoff whose held retry
   *  facts are missing or inconsistent. Nothing is saved, compiled or
   *  advanced; the held snapshot and handle are unchanged. */
  private invocationRecoveryUnavailable(
    session: McpSession,
    detail: string,
  ): AdvanceResult {
    return {
      sessionId: session.sessionId,
      round: session.currentRound,
      ...this.heldHandle(session),
      ...this.transactionFacts(session),
      prompt: null,
      submissionError: {
        code: "invalid_argument",
        details: { reason_code: "invocation_recovery_unavailable", detail },
      },
      stopDetail: detail,
    };
  }

  /** v4.0.5: map a compile failure onto the existing stalled/coverage result.
   *  Returns null for an unexpected error so the caller can rethrow it. */
  private compileStalledResult(
    session: McpSession,
    error: unknown,
    detail: string,
    operation?: OperationContext,
  ): AdvanceResult | null {
    if (error instanceof ProjectionCoverageError) {
      return this.stalledAfterCommit(
        session.sessionId, session, error.message,
        { code: "projection_incomplete", details: { coverage: error.coverage } },
        operation,
      );
    }
    if (error instanceof CompileFailureError) {
      return this.stalledAfterCommit(
        session.sessionId, session,
        `${detail}: ${error.message}. The previous prompt and handle are ` +
        "unchanged; call loopforge_resume to retry.",
        undefined,
        operation,
      );
    }
    return null;
  }

  /** Inline prompts have no reference to repair. Only reproduce the held
   *  compilation if the expected path or exact file bytes changed. A match
   *  repairs just the derived file and never saves or rotates the handle. */
  private async ensureHeldStateFile(
    session: McpSession,
    held: RoundTransactionSnapshot,
    operation?: OperationContext,
    context?: HistoryContext,
  ): Promise<AdvanceResult | null> {
    const artifact = held.promptArtifact;
    if (!artifact?.stateFileDigest ||
        stateFileMatches(session.loopId, artifact.stateFileDigest)) return null;
    const inputs = artifact.currentUserInstruction !== undefined
      ? { currentUserInstruction: artifact.currentUserInstruction }
      : {};
    if (getPolicy().state_file.enabled) {
      const request = buildLoopRequest(session, inputs);
      request.round = held.round;
      request.attempt = held.attempt;
      try {
        const replay = await this.driver(session.engine, session.loopId)
          .recompileHeld(request, held, operation, context?.history);
        operation?.guardSession(session);
        if (replay.artifact?.promptHash === artifact.promptHash &&
            replay.artifact.stateHash === artifact.stateHash &&
            replay.artifact.stateFileDigest === artifact.stateFileDigest &&
            replay.stateFileContent) {
          writeStateFile(session.loopId, replay.stateFileContent);
          return this.heldPromptResult(session, undefined, context);
        }
      } catch (error) {
        if (error instanceof OperationInterruptedError ||
            error instanceof SessionLeaseConflictError) throw error;
        logEvent("state_file_republish_failed", {
          loopId: session.loopId, round: held.round, error: String(error),
        });
      }
    }
    // Changed inputs or an unwritable file use the guarded save/publication
    // path. Any inline fallback is durable before its handle is delivered.
    return this.recompileHeldPrompt(session, held, inputs, operation, context);
  }

  private async heldPromptWithInputs(
    session: McpSession,
    inputs?: InvocationInputs,
    operation?: OperationContext,
    context?: HistoryContext,
  ): Promise<AdvanceResult | null> {
    const held = heldPromptSnapshot(session);
    if (!held?.promptArtifact) return null;
    const instruction = inputs?.currentUserInstruction;
    if (instruction === undefined ||
        instruction === held.promptArtifact.currentUserInstruction) {
      const repaired = await this.ensureHeldStateFile(
        session, held, operation, context);
      return repaired ?? this.heldPromptResult(session, undefined, context);
    }
    return this.recompileHeldPrompt(session, held, {
      currentUserInstruction: instruction,
    }, operation, context);
  }

  /** v4.0.5: the public `loopforge_next` instruction-recompile entry. It only
   *  recompiles the held prompt for a new invocation instruction: no
   *  submission, no round/attempt change, no evidence collection. The handle
   *  was validated by SessionManager before its queue and lease heartbeat. */
  async recompileHeldWithInstruction(
    session: McpSession,
    instruction: string,
    operation?: OperationContext,
    context?: HistoryContext,
  ): Promise<AdvanceResult> {
    operation?.guardSession(session);
    const held = heldPromptSnapshot(session);
    if (!held?.promptArtifact) {
      return {
        sessionId: session.sessionId,
        round: session.currentRound,
        prompt: null,
        submissionError: {
          code: "invalid_argument",
          details: {
            reason_code: "no_held_prompt",
            detail: "No held prompt exists to recompile.",
          },
        },
      };
    }
    if (instruction === held.promptArtifact.currentUserInstruction) {
      return await this.heldPromptWithInputs(session, { currentUserInstruction: instruction },
        operation, context) ?? {
        sessionId: session.sessionId,
        round: session.currentRound,
        prompt: null,
      };
    }
    return this.recompileHeldPrompt(session, held, {
      currentUserInstruction: instruction,
    }, operation, context);
  }

  /** v4.1.5: publish an operator answer into the SAME held round/attempt. The
   *  response record is already written; this compiles the same prompt with
   *  the new exchange and returns the new handle. A compile failure keeps the
   *  session paused (the caller restores it) so the fact can be retried. */
  async recompileHeldForOperatorResponse(
    session: McpSession,
    held: RoundTransactionSnapshot,
    requestId: string,
    operation: OperationContext,
    context: HistoryContext,
  ): Promise<AdvanceResult> {
    return this.recompileHeldPrompt(
      session,
      held,
      held.promptArtifact?.currentUserInstruction !== undefined
        ? { currentUserInstruction: held.promptArtifact.currentUserInstruction }
        : {},
      operation,
      context,
      {
        requestIds: [...(held.operatorAssistanceRequestIds ?? [])],
        pendingRequestId: requestId,
        keepPausedOnCompileFailure: true,
      },
    );
  }

  /** The committed view of a held round on its own branch. A
   *  held prompt whose round already committed is a STALE view: a crash
   *  landed between the Vault commit and the session save, and
   *  `autoResumeAll` restored the OLD held snapshot. */
  private committedHeldView(
    held: RoundTransactionSnapshot,
    history: CommittedHistory,
  ): CommittedRoundView | undefined {
    return history.rounds.find((view) =>
      view.round === held.round &&
      (view.branchId ?? rootBranchId(held.loopId)) === held.branchId);
  }

  /** Refuse to act on a stale held prompt. Re-keying it (dream,
   *  instruction recompile) would bypass the transactionId replay check, so
   *  the next submission would overwrite the committed evaluation; a recovery
   *  from it would abandon a committed round the Agent has not seen. Resume
   *  reconciles the commit instead. SessionManager runs it for a recovery
   *  BEFORE the target lookup, so a stale view never reaches target checks,
   *  a lease renewal or a directive. */
  committedHeldGuard(
    session: McpSession,
    held: RoundTransactionSnapshot,
    history: CommittedHistory,
  ): AdvanceResult | null {
    const committed = this.committedHeldView(held, history);
    return committed ? this.committedHeldResult(session, held, committed) : null;
  }

  private committedHeldResult(
    session: McpSession,
    held: RoundTransactionSnapshot,
    committed: CommittedRoundView,
  ): AdvanceResult {
    const detail =
      `Round ${held.round} is already committed on this branch; the held ` +
      "prompt is stale. Call loopforge_resume to reconcile the committed " +
      "round before continuing.";
    return {
      sessionId: session.sessionId,
      round: session.currentRound,
      prompt: null,
      submissionError: {
        // Its own code: the fix is loopforge_resume, never a resubmission, so
        // it must not ride a retryable payload code (invalid_argument).
        code: "round_already_committed",
        details: {
          reason_code: "round_already_committed",
          round: held.round,
          transaction_id: committed.transactionId ?? committed.roundId,
          detail,
        },
      },
      stopDetail: detail,
    };
  }

  /** v4.0.5: compile a held prompt again without collecting evidence, writing
   *  the Vault, changing attempt/round or touching retry counters. */
  private async recompileHeldPrompt(
    session: McpSession,
    held: RoundTransactionSnapshot,
    inputs: InvocationInputs & { invocationRecovery?: boolean },
    operation?: OperationContext,
    context?: HistoryContext,
    assistance?: {
      requestIds?: string[];
      pendingRequestId?: string;
      /** v4.1.5: a respond compile keeps the session paused on failure so
       *  resume/respond can retry the SAME compile; the response is durable. */
      keepPausedOnCompileFailure?: boolean;
    },
  ): Promise<AdvanceResult> {
    // One history read before the compile, and the same guards
    // the dream path runs (cache re-sync, committed round, decided attempt).
    const history = context?.history ??
      loadCommittedHistory(this.store, session.loopId);
    const guard = this.heldRecompileGuard(session, held, history);
    if (guard) return guard;
    const request = buildLoopRequest(session, inputs);
    if (inputs.invocationRecovery) request.invocation_recovery = true;
    if (assistance) {
      request.operator_assistance_request_ids = [
        ...(assistance.requestIds ?? held.operatorAssistanceRequestIds),
      ];
      if (assistance.pendingRequestId !== undefined) {
        request.pending_operator_assistance_request_id =
          assistance.pendingRequestId;
      }
    }
    let prepared: PreparedRound;
    try {
      prepared = await this.driver(session.engine, session.loopId)
        .recompileHeld(request, held, operation, history);
    } catch (error) {
      if (error instanceof OperationInterruptedError) throw error;
      if (assistance?.keepPausedOnCompileFailure &&
          (error instanceof CompileFailureError ||
           error instanceof ProjectionCoverageError)) {
        // The response record is already durable. Keep the session paused
        // (the caller restores the in-memory status) and let resume/respond
        // retry this SAME compile; never advance or fabricate a prompt.
        return {
          sessionId: session.sessionId,
          round: session.currentRound,
          prompt: null,
          sessionStatus: "paused",
          ...(session.pauseReason ? { pauseReason: session.pauseReason } : {}),
          stopDetail:
            `The operator response was recorded, but the prompt could not be ` +
            `recompiled: ${error.message}. Call loopforge_resume to retry; the ` +
            "response is durably stored.",
          submissionError: {
            code: error instanceof ProjectionCoverageError
              ? "projection_incomplete"
              : "assistance_unavailable",
            details: {
              reason_code: "assistance_prompt_pending",
              request_id: assistance.pendingRequestId ?? "",
              ...(error instanceof ProjectionCoverageError
                ? { coverage: error.coverage }
                : {}),
            },
          },
        };
      }
      const stalled = this.compileStalledResult(
        session, error, "The held prompt could not be recompiled", operation,
      );
      if (stalled) return stalled;
      throw error;
    }
    operation?.guardSession(session);
    return this.persistPrepared(
      session,
      {
        prompt: prepared.prompt,
        level: prepared.level,
        baseline: prepared.evidenceBaseline,
        snapshot: prepared.snapshot,
        stateFileContent: prepared.stateFileContent,
        warnings: prepared.warnings ?? [],
      },
      this.resumeWarnings(session, prepared.warnings),
      false,
      operation,
      history,
    );
  }

  /** The guards every path that replaces a held prompt shares —
   *  `loopforge_dream` and every held recompile (instruction-only next, a new
   *  resume/unpause instruction, a lost invocation). Escalation comes from the
   *  held retry context, not a counter: after a restart the same snapshot must
   *  still compile with the same boundary. So: re-sync it, refuse a held round that already
   *  committed, and refuse an attempt whose rejection is already decided.
   *  ONE history read is supplied by the caller. */
  heldRecompileGuard(
    session: McpSession,
    held: RoundTransactionSnapshot,
    history: CommittedHistory,
  ): AdvanceResult | null {
    const committed = this.committedHeldGuard(session, held, history);
    if (committed) return committed;
    const decided = governanceRejectionAtOrAfterAttempt(
      history, held.branchId, held.round, held.attempt);
    if (decided && held.retryContext?.rejectedAttempt !== decided.attempt) {
      return this.decidedAttemptResult(session, decided);
    }
    return null;
  }

  /** v4.1.4: the committed rejection that already decided the held attempt
   *  while the session has not moved to its retry, or null. A crash between
   *  the governance event and the retry snapshot's save leaves exactly this
   *  state. */
  private decidedRejection(
    session: McpSession,
    history: CommittedHistory,
  ): EnforcementRejectedEvent | null {
    const held = session.roundSnapshot;
    const activeBranch = history.branch.branchId || rootBranchId(session.loopId);
    const decided = held
      ? governanceRejectionAtOrAfterAttempt(
          history, held.branchId, held.round, held.attempt)
      : governanceRejectionAtOrAfterAttempt(
          history, activeBranch, session.currentRound, 1);
    return decided && held?.retryContext?.rejectedAttempt !== decided.attempt
      ? decided
      : null;
  }

  /** v4.1.4: refuse a submission for a decided attempt. SessionManager runs it
   *  before the lease heartbeat too, so the refusal writes nothing and a
   *  stalled session gets this answer rather than a lease conflict. */
  decidedAttemptGuard(
    session: McpSession,
    history: CommittedHistory,
  ): AdvanceResult | null {
    const decided = this.decidedRejection(session, history);
    return decided ? this.decidedAttemptResult(session, decided) : null;
  }

  /** v4.1.4: the ONE refusal for a held attempt whose rejection is committed
   *  but whose retry state was never saved (a crash between the governance
   *  event and the session save). The attempt cannot be resubmitted, and
   *  resume fails closed rather than fabricate the rejected attempt's findings
   *  or posture — so the refusal names the exits that work. */
  private decidedAttemptResult(
    session: McpSession,
    decided: EnforcementRejectedEvent,
  ): AdvanceResult {
    const handle = makeSubmissionHandle(session);
    return {
      sessionId: session.sessionId,
      round: session.currentRound,
      ...(handle ? { submissionHandle: handle } : {}),
      prompt: null,
      stopDetail:
        `Attempt ${decided.round}.${decided.attempt} already has a committed ` +
        `rejection (${decided.checkId}). ${governanceRecoveryExits(handle !== null)}`,
      submissionError: {
        code: "governance_attempt_already_decided",
        details: {
          reason_code: "governance_attempt_already_decided",
          event_id: decided.eventId,
        },
      },
    };
  }

  /** v4.1.4: resume/unpause fail closed on a committed rejection without its
   *  retry state. The held handle rides the stalled result, because a
   *  recovery directive is one of the two exits that still work. */
  private governanceRecoveryIncompleteResult(
    session: McpSession,
    decided: EnforcementRejectedEvent,
    operation?: OperationContext,
  ): AdvanceResult {
    const handle = makeSubmissionHandle(session);
    return {
      ...this.stalledAfterCommit(
        session.sessionId,
        session,
        `Attempt ${decided.round}.${decided.attempt} has a committed rejection ` +
        `(${decided.checkId}), but its retry snapshot is missing. Resume is ` +
        `blocked (governance_recovery_incomplete). ${governanceRecoveryExits(handle !== null)}`,
        {
          code: "projection_incomplete",
          details: {
            reason_code: "governance_recovery_incomplete",
            event_id: decided.eventId,
          },
        },
        operation,
      ),
      ...(handle ? { submissionHandle: handle } : {}),
    };
  }

  /** v4.1.4 (plan §二.2 step 1): the structural half of a dream's validation
   *  — shape and the DREAM operation ceiling. It needs no history, so
   *  SessionManager runs it before the queue and the lease heartbeat: a
   *  malformed patch has zero side effects and the same handle stays valid. */
  dreamStructureRefusal(
    session: McpSession,
    held: RoundTransactionSnapshot,
    rawPatch: unknown,
  ): AdvanceResult | null {
    const issues = loopMemoryStructureIssues(
      rawPatch, LOOP_MEMORY_LIMITS.dreamPatchMaxOperations);
    if (issues.length === 0) return null;
    return this.dreamInvalid(
      session, held, "invalid_patch", DREAM_INVALID_PATCH_DETAIL, issues);
  }

  /** v4.1.4: every dream decision that only READS — the per-round cap, the
   *  patch against the held round's dream-aware baseline, and no_effect.
   *  SessionManager runs it inside the queue but BEFORE the lease heartbeat,
   *  so a refused or no-effect dream writes nothing at all (not even the
   *  lease renewal). ONE history read is supplied by the caller. */
  planDream(
    session: McpSession,
    held: RoundTransactionSnapshot,
    rawPatch: unknown,
    context?: HistoryContext,
  ): { kind: "result"; result: AdvanceResult } | DreamPlan {
    if (held.dreams.length >= LOOP_MEMORY_LIMITS.maxDreamsPerRound) {
      return {
        kind: "result",
        result: this.dreamInvalid(
          session,
          held,
          "dream_limit",
          `This held round already records ${held.dreams.length} dreams; at ` +
          `most ${LOOP_MEMORY_LIMITS.maxDreamsPerRound} may commit with it.`,
        ),
      };
    }
    const history = context?.history ??
      loadCommittedHistory(this.store, session.loopId);
    const base = evaluationMemoryBase(history, held.round, held.dreams);
    // The dream ceiling (64) applies to EVERY validation of this patch,
    // including the effect classification below; the default (16) is the
    // evaluation/directive ceiling and would reject a legal dream.
    const options = {
      allowRemove: true,
      maxOperations: LOOP_MEMORY_LIMITS.dreamPatchMaxOperations,
    };
    const validation = validateLoopMemoryPatch(rawPatch, base, options);
    if (validation.issues.length > 0 || !validation.patch) {
      return {
        kind: "result",
        result: this.dreamInvalid(
          session, held, "invalid_patch", DREAM_INVALID_PATCH_DETAIL,
          validation.issues),
      };
    }
    const effect = loopMemoryEffect(base, validation.patch, options);
    if (!effect) {
      return {
        kind: "result",
        result: {
          sessionId: session.sessionId,
          round: session.currentRound,
          ...this.heldHandle(session),
          prompt: null,
          dream: {
            applied: false,
            reason: "no_effect",
            memory: null,
            dreams_this_round: held.dreams.length,
            delivery: "full",
            ...(held.promptArtifact?.stateHash !== undefined
              ? { stateHash: held.promptArtifact.stateHash }
              : {}),
            attempt: held.attempt,
          },
        },
      };
    }
    return { kind: "apply", patch: validation.patch, effect };
  }

  /** v4.1.4: apply ONE planned dream to the held round. It never advances the
   *  round, collects evidence, writes a Vault round or runs a command. The
   *  candidate snapshot (held + this dream) is compiled first and installed
   *  only after the compile and the session save succeed; a failure reverts
   *  everything and never stalls the session (P6). */
  async applyDream(
    session: McpSession,
    held: RoundTransactionSnapshot,
    plan: DreamPlan,
    operation?: OperationContext,
    context?: HistoryContext,
    delivery: DreamDelivery = "full",
  ): Promise<AdvanceResult> {
    const history = context?.history ??
      loadCommittedHistory(this.store, session.loopId);
    const effect = plan.effect;
    const candidate: RoundTransactionSnapshot = {
      ...held,
      dreams: [...held.dreams, plan.patch],
    };
    // v4.1.4 (P15): the current instruction comes from the HELD artifact, not
    // from mutable session state. Every other compile input is unchanged.
    const instruction = held.promptArtifact?.currentUserInstruction;
    const request = buildLoopRequest(
      session,
      instruction !== undefined
        ? { currentUserInstruction: instruction }
        : undefined,
    );
    let prepared: PreparedRound;
    try {
      prepared = await this.driver(session.engine, session.loopId)
        .recompileHeld(request, candidate, operation, history);
    } catch (error) {
      if (error instanceof OperationInterruptedError) throw error;
      // Only a compile-pipeline failure is a dream refusal worth retrying —
      // the same classification `compileStalledResult` uses. A projection
      // defect or an unreadable/legacy history is a state condition: it
      // propagates to the transport's non-retryable mapping. Nothing was
      // installed or saved, so every path keeps zero side effects.
      if (!(error instanceof CompileFailureError)) throw error;
      return this.dreamInvalid(session, held, "compile_failed", error.message);
    }
    operation?.guardSession(session);
    // The candidate is installed ONLY after the compile succeeded. A save
    // failure reverts it without persisting or stalling (P6).
    const previousSnapshot = session.roundSnapshot;
    session.roundSnapshot = prepared.snapshot;
    try {
      this.saveWithOperation(session, operation);
    } catch (error) {
      session.roundSnapshot = previousSnapshot;
      if (error instanceof OperationInterruptedError ||
          error instanceof SessionLeaseConflictError) {
        throw error;
      }
      logEvent("session_save_failed", {
        loopId: session.loopId,
        round: session.currentRound,
        error: String(error),
      });
      return this.dreamInvalid(
        session,
        held,
        "save_failed",
        "The recompiled prompt could not be saved: " +
        `${String(error).slice(0, 300)}. The held prompt and handle are unchanged.`,
      );
    }
    // v4.1.7: publish after the candidate save. A failed publication replaces
    // the candidate prompt inline; the dream itself is already saved.
    const publication = await this.publishPreparedStateFile(
      session, this.stateFileFacts(prepared), operation, history);
    const effective = publication.prepared;
    // The delivery decision is a RESPONSE choice only; the candidate above is
    // already saved and is the one held transaction either way.
    const deliveryFacts = delivery === "effect"
      ? await this.dreamDeliveryFacts(
          session, held, effective, publication.warning, operation, history)
      : { delivery: "full" as const };
    return {
      sessionId: session.sessionId,
      round: session.currentRound,
      ...this.heldHandle(session),
      ...this.transactionFacts(session),
      ...this.contextFacts(effective.snapshot.promptArtifact),
      prompt: effective.prompt,
      level: effective.level,
      warnings: [
        ...this.resumeWarnings(session, effective.warnings),
        ...(publication.warning ? [publication.warning] : []),
      ],
      dream: {
        applied: true,
        reason: "applied",
        memory: effect,
        dreams_this_round: effective.snapshot.dreams.length,
        delivery: deliveryFacts.delivery,
        ...(deliveryFacts.delivery === "full" &&
            "delivery_fallback" in deliveryFacts
          ? { delivery_fallback: deliveryFacts.delivery_fallback }
          : {}),
        ...(effective.snapshot.promptArtifact?.stateHash !== undefined
          ? { stateHash: effective.snapshot.promptArtifact.stateHash }
          : {}),
        attempt: effective.snapshot.attempt,
      },
    };
  }

  /** v4.1.7: decide whether a requested `effect` delivery is safe. The rules
   *  compare only structural fields, stable identities and hashes — never the
   *  meaning of memory text. */
  private async dreamDeliveryFacts(
    session: McpSession,
    held: RoundTransactionSnapshot,
    candidate: StateFilePrepared,
    publicationWarning: string | undefined,
    operation?: OperationContext,
    history?: CommittedHistory,
  ): Promise<
    | { delivery: "full"; delivery_fallback: NonNullable<DreamOutcome["delivery_fallback"]> }
    | { delivery: "effect" }
  > {
    const heldArtifact = held.promptArtifact;
    const candidateArtifact = candidate.artifact;
    if (!heldArtifact || !candidateArtifact) {
      return { delivery: "full", delivery_fallback: "held_prompt_changed" };
    }
    if (publicationWarning?.startsWith("state_file_unavailable")) {
      return { delivery: "full", delivery_fallback: "state_file_unavailable" };
    }
    if (getPolicy().state_file.enabled &&
        (heldArtifact.operatorAssistanceRequestIds ?? []).length > 0) {
      // The prompt's operator-assistance reference is bound to the state hash;
      // a reduced response would leave the Agent's in-context reference stale.
      return { delivery: "full", delivery_fallback: "operator_assistance_reference" };
    }
    let reproduced: PreparedRound;
    try {
      const instruction = heldArtifact.currentUserInstruction;
      const request = buildLoopRequest(
        session,
        instruction !== undefined
          ? { currentUserInstruction: instruction }
          : undefined,
      );
      request.round = held.round;
      request.attempt = held.attempt;
      reproduced = await this.driver(session.engine, session.loopId)
        .recompileHeld(request, held, operation, history);
    } catch (error) {
      if (error instanceof OperationInterruptedError) throw error;
      return { delivery: "full", delivery_fallback: "held_prompt_changed" };
    }
    const reproducedArtifact = reproduced.artifact;
    if (!reproducedArtifact ||
        reproducedArtifact.promptHash !== heldArtifact.promptHash ||
        reproducedArtifact.stateHash !== heldArtifact.stateHash) {
      return { delivery: "full", delivery_fallback: "held_prompt_changed" };
    }
    const same = (field: keyof typeof heldArtifact): boolean =>
      JSON.stringify(candidateArtifact[field] ?? null) ===
      JSON.stringify(heldArtifact[field] ?? null);
    const structuralSame =
      same("level") &&
      same("contextMode") &&
      same("contextReason") &&
      same("invocationStartRound") &&
      same("round") &&
      same("attempt") &&
      same("guidanceId") &&
      same("sections") &&
      same("droppedSections") &&
      same("protectedOverflow") &&
      same("coverage") &&
      same("warnings") &&
      same("currentUserInstruction") &&
      same("operatorAssistanceRequestIds");
    if (!structuralSame) {
      return { delivery: "full", delivery_fallback: "action_surface_changed" };
    }
    if (truncatedSectionsOf(candidateArtifact).length > 0 ||
        truncatedSectionsOf(reproducedArtifact).length > 0) {
      // A truncated optional section is counted as INCLUDED, so a structural
      // compare cannot see the cut. Any truncation → full.
      return { delivery: "full", delivery_fallback: "action_surface_changed" };
    }
    return { delivery: "effect" };
  }

  private dreamInvalid(
    session: McpSession,
    held: RoundTransactionSnapshot,
    reason: string,
    detail: string,
    issues?: ReadonlyArray<{ path: string; code: string; detail: string }>,
  ): AdvanceResult {
    return {
      sessionId: session.sessionId,
      round: session.currentRound,
      ...this.heldHandle(session),
      prompt: null,
      stopDetail: detail,
      submissionError: {
        code: "dream_invalid",
        details: {
          reason_code: reason,
          ...(issues && issues.length > 0
            ? { memory_errors: [...issues] }
            : {}),
        },
      },
      dream: {
        applied: false,
        reason,
        memory: null,
        dreams_this_round: held.dreams.length,
      },
    };
  }

  /** v4.0.5: compile the retry prompt for a rejected attempt that has no held
   *  prompt (its retry compile failed before). This is the one path that
   *  creates the next attempt for such a session. */
  private async prepareRetryWithInputs(
    session: McpSession,
    rejected: RoundTransactionSnapshot,
    opts: {
      currentUserInstruction?: string;
      invocationRecovery?: boolean;
      operation?: OperationContext;
      context?: HistoryContext;
    },
  ): Promise<AdvanceResult> {
    const retryContext = rejected.retryContext;
    if (!retryContext) {
      throw new Error("prepareRetryWithInputs requires a retry context");
    }
    const request = buildLoopRequest(session, opts);
    let prepared: PreparedRound;
    try {
      prepared = await this.driver(session.engine, session.loopId).prepareRetry(
        request,
        rejected,
        retryContext.rejectionNotice,
        {
          ...(opts.invocationRecovery ? { invocationRecovery: true } : {}),
          ...(opts.operation ? { operation: opts.operation } : {}),
          ...(opts.context ? { history: opts.context.history } : {}),
        },
      );
    } catch (error) {
      if (error instanceof OperationInterruptedError) throw error;
      const stalled = this.compileStalledResult(
        session, error, "The retry prompt could not be compiled", opts.operation,
      );
      if (stalled) return stalled;
      throw error;
    }
    opts.operation?.guardSession(session);
    return this.persistPrepared(
      session,
      {
        prompt: prepared.prompt,
        level: prepared.level,
        baseline: prepared.evidenceBaseline,
        snapshot: prepared.snapshot,
        stateFileContent: prepared.stateFileContent,
        warnings: prepared.warnings ?? [],
      },
      this.resumeWarnings(session, prepared.warnings),
      false,
      opts.operation,
      opts.context?.history,
    );
  }

  /** v4.1.1: recompile the held prompt in cold context when the host declared
   *  the original invocation lost. A held fresh prompt is already clean
   *  context (idempotent no-op). A held `same_invocation` prompt is attempt 1
   *  of a continuing conversation, so there is no retry context to validate:
   *  it is recompiled directly as `fresh_invocation / invocation_recovery`.
   *  A held `same_round_retry` keeps its retry-context checks. A rejected
   *  attempt whose retry prompt never compiled is compiled for real.
   *  Instruction-only recompiles are handled by the unified held-prompt entry.
   *  One history read: the caller's request snapshot is reused. */
  private async recompileForLostInvocation(
    session: McpSession,
    inputs: ResumeInputs,
    operation?: OperationContext,
    context?: HistoryContext,
  ): Promise<AdvanceResult | null> {
    const invocationLost = inputs.invocationLost === true;
    if (!invocationLost && inputs.currentUserInstruction === undefined) {
      return null;
    }
    const held = session.roundSnapshot?.round === session.currentRound
      ? session.roundSnapshot
      : undefined;

    // A rejected attempt whose retry prompt never compiled: there is nothing
    // to re-deliver, so the retry prompt is compiled for real. Instruction
    // inheritance is scoped to this same logical round.
    if (held?.phase === "rejected" && held.retryContext) {
      const instruction = inputs.currentUserInstruction ??
        held.promptArtifact?.currentUserInstruction;
      return this.prepareRetryWithInputs(session, held, {
        ...(instruction !== undefined
          ? { currentUserInstruction: instruction }
          : {}),
        invocationRecovery: invocationLost &&
          held.attempt + 1 < RETRY_CLEAN_CONTEXT_ATTEMPT,
        operation,
        context,
      });
    }

    if (held?.phase !== "prompted" || !held.promptArtifact) return null;
    // A held clean-context prompt is already the cold-context prompt.
    if (held.promptArtifact.contextMode === "fresh_invocation") return null;
    // A plain instruction recompile is handled by the unified held-prompt
    // entry; only the lost invocation rebuilds the context boundary.
    if (!invocationLost) return null;

    const instruction = inputs.currentUserInstruction ??
      held.promptArtifact.currentUserInstruction;
    const recover = () => this.recompileHeldPrompt(session, held, {
      ...(instruction !== undefined
        ? { currentUserInstruction: instruction }
        : {}),
      invocationRecovery: true,
    }, operation, context);

    // v4.1.1: `same_invocation` is attempt 1 of a continuing conversation.
    // There is no retry context by construction; nothing to validate.
    if (held.promptArtifact.contextMode === "same_invocation") {
      return recover();
    }

    if (!held.retryContext) {
      return this.invocationRecoveryUnavailable(
        session,
        "The held in-context retry has no retry context, so the same attempt " +
        "cannot be recompiled in cold context.",
      );
    }
    if (held.retryContext.attempt !== held.attempt ||
        held.retryContext.rejectedAttempt + 1 !== held.attempt) {
      return this.invocationRecoveryUnavailable(
        session,
        "The held retry context does not match the held attempt, so the same " +
        "attempt cannot be recompiled in cold context.",
      );
    }
    if (held.attempt >= RETRY_CLEAN_CONTEXT_ATTEMPT) {
      return this.invocationRecoveryUnavailable(
        session,
        "The retry has reached the clean-context attempt; it is already clean " +
        "context and is not rewritten as an invocation recovery.",
      );
    }
    return recover();
  }

  /** A rejected round still owns its original before-image. Recover its next
   *  attempt through the same retry preparation used by a live rejection;
   *  ordinary prepare would recapture evidence and reset snapshot.attempt.
   *  v4.0.5: the instruction travels with the compile and is inherited from
   *  the rejected prompt within the same logical round. */
  private prepareMissingPrompt(
    session: McpSession,
    inputs?: InvocationInputs,
    operation?: OperationContext,
    context?: HistoryContext,
  ): Promise<PreparedRound> {
    const driver = this.driver(session.engine, session.loopId);
    const rejected = session.roundSnapshot;
    if (rejected?.phase === "rejected" && rejected.retryContext) {
      const instruction = inputs?.currentUserInstruction ??
        rejected.promptArtifact?.currentUserInstruction;
      const request = buildLoopRequest(
        session,
        instruction !== undefined ? { currentUserInstruction: instruction } : undefined,
      );
      return driver.prepareRetry(
        request, rejected, rejected.retryContext.rejectionNotice,
        {
          // v4.1.1: this retry prompt never reached an invocation. It is
          // compiled for a new invocation; the escalation threshold still
          // owns its own (already fresh) boundary.
          invocationRecovery: true,
          ...(operation ? { operation } : {}),
          ...(context ? { history: context.history } : {}),
        },
      );
    }
    const request = buildLoopRequest(session, inputs);
    request.invocation_recovery = true;
    return driver.prepare(
      request,
      session.loopId,
      session.currentRound,
      {
        ...this.prepareOptions(session),
        operation,
        ...(context ? { history: context.history } : {}),
      },
    );
  }

  /** Resume tail: the session has been reconstructed and registered. Reconcile
   *  a committed-but-undelivered round, restore the held prompt, or recover a
   *  missing prompt from current round state. v3.7: async — compilation runs
   *  through RoundDriver.prepare like unpause (the prepareSync fallback was
   *  removed); a failed compile now degrades to the same stalled terminal
   *  result unpause returns instead of persisting a null prompt.
   *  v4.0.5: an `invocationLost` retry is recompiled as a cold-context prompt
   *  for the SAME logical round/attempt, before the ordinary held-prompt path. */
  /** v4.1.5: publish a recorded operator answer after a restart or a failed
   *  compile. It only runs for a session that names a pending request; a
   *  paused session with no answer is returned as pending by the manager
   *  BEFORE this path. A missing/unreadable request fails closed. */
  private async completeOperatorResponseRecovery(
    session: McpSession,
    inputs?: InvocationInputs,
    operation?: OperationContext,
    context?: HistoryContext,
  ): Promise<AdvanceResult | null> {
    const requestId = session.pendingOperatorRequestId;
    if (!requestId || session.pauseReason !== "operator_assistance") return null;
    const history = context?.history ??
      loadCommittedHistory(this.store, session.loopId);
    const found = findOperatorRequestById(
      history.entries, session.loopId, requestId);
    if (!found.request) {
      const detail =
        `Operator request ${requestId} is missing or unreadable` +
        (found.detail ? `: ${found.detail}` : "") +
        ". The session is stalled; call loopforge_resume to retry, or " +
        "loopforge_stop to end the loop.";
      return this.stalledForAssistance(
        session, detail, requestId, "assistance_unavailable", operation);
    }
    if (!found.response) {
      const detail =
        `Operator request ${requestId} has no recorded response yet. The ` +
        "session is stalled; deliver the operator's answer with " +
        "loopforge_operator_assist(operation=\"respond\") or stop the loop.";
      return this.stalledForAssistance(
        session, detail, requestId, "assistance_response_missing", operation);
    }
    const held = heldPromptSnapshot(session);
    if (!held ||
        found.request.transactionId !== held.transactionId ||
        found.request.round !== held.round ||
        found.request.attempt !== held.attempt ||
        found.request.branchId !== held.branchId) {
      const detail =
        `Operator request ${requestId} does not belong to the current held ` +
        "round/attempt. The session is stalled; call loopforge_stop to end it.";
      return this.stalledForAssistance(
        session, detail, requestId, "assistance_request_mismatch", operation);
    }
    // The answer is a fact; publish it into the SAME held round/attempt. A
    // compile failure keeps the wait (and the durable response) so the next
    // resume retries the SAME compile instead of losing the exchange.
    session.status = "running";
    session.pauseReason = undefined;
    session.pendingOperatorRequestId = undefined;
    const respondInputs = inputs?.currentUserInstruction !== undefined
      ? inputs
      : held.promptArtifact?.currentUserInstruction !== undefined
        ? { currentUserInstruction: held.promptArtifact.currentUserInstruction }
        : (inputs ?? {});
    const result = await this.recompileHeldPrompt(
      session, held, respondInputs, operation, context, {
        requestIds: [...(held.operatorAssistanceRequestIds ?? [])],
        pendingRequestId: requestId,
        keepPausedOnCompileFailure: true,
      });
    if (result.prompt === null) {
      session.status = "paused";
      session.pauseReason = "operator_assistance";
      session.pendingOperatorRequestId = requestId;
      try {
        this.saveWithOperation(session, operation, { releaseLease: true });
      } catch {
        // The in-memory guard remains; the next resume repairs it.
      }
    }
    return result;
  }

  async resume(
    session: McpSession,
    inputs?: ResumeInputs,
    operation?: OperationContext,
    context?: HistoryContext,
  ): Promise<AdvanceResult> {
    operation?.guardSession(session);
    const governance = this.governanceGuard(session, context);
    if (governance) return governance;
    const decided = this.decidedRejection(
      session, context?.history ?? loadCommittedHistory(this.store, session.loopId));
    if (decided) {
      return this.governanceRecoveryIncompleteResult(session, decided, operation);
    }
    const pendingRecovery = await this.completePendingRecovery(
      session, inputs, operation, context);
    if (pendingRecovery) return pendingRecovery;

    const reconciled = await this.reconcileCommittedRound(
      session, inputs, operation, context);
    if (reconciled) return reconciled;

    const operatorRecovery = await this.completeOperatorResponseRecovery(
      session, inputs, operation, context);
    if (operatorRecovery) return operatorRecovery;

    const retryRecovery = await this.recompileForLostInvocation(
      session, inputs ?? {}, operation, context);
    if (retryRecovery) return retryRecovery;

    const restored = await this.heldPromptWithInputs(session, inputs, operation, context);
    if (restored) return restored;

    // Missing held prompt: compile (async) once, then persist it.
    let prepared: PreparedRound;
    try {
      prepared = await this.prepareMissingPrompt(session, inputs, operation, context);
    } catch (error) {
      if (error instanceof OperationInterruptedError) throw error;
      if (error instanceof ProjectionCoverageError) {
        return this.stalledAfterCommit(
          session.sessionId, session, error.message,
          { code: "projection_incomplete", details: { coverage: error.coverage } },
          operation,
        );
      }
      if (error instanceof CompileFailureError) {
        return this.stalledAfterCommit(
          session.sessionId, session,
          `The compiler could not produce a prompt during resume: ${error.message}. Call loopforge_resume to retry.`,
          undefined,
          operation,
        );
      }
      throw error;
    }
    return this.persistPrepared(
      session,
      {
        prompt: prepared.prompt,
        level: prepared.level,
        baseline: prepared.evidenceBaseline,
        snapshot: prepared.snapshot,
        stateFileContent: prepared.stateFileContent,
        warnings: prepared.warnings ?? [],
      },
      this.resumeWarnings(session, prepared.warnings),
      false,
      operation,
      context?.history,
    );
  }

  /** Unpause tail: the session has been reconstructed and registered with
   *  status "running". Reconcile a committed round, restore the held prompt,
   *  or compile the next prompt from the committed window. v4.0.5: the same
   *  invocation inputs and cold-handoff recompile apply here. */
  async unpause(
    session: McpSession,
    inputs?: ResumeInputs,
    operation?: OperationContext,
    context?: HistoryContext,
  ): Promise<AdvanceResult> {
    operation?.guardSession(session);
    const governance = this.governanceGuard(session, context);
    if (governance) return governance;
    const decided = this.decidedRejection(
      session, context?.history ?? loadCommittedHistory(this.store, session.loopId));
    if (decided) {
      return this.governanceRecoveryIncompleteResult(session, decided, operation);
    }
    const pendingRecovery = await this.completePendingRecovery(
      session, inputs, operation, context);
    if (pendingRecovery) return pendingRecovery;

    const reconciled = await this.reconcileCommittedRound(
      session, inputs, operation, context);
    if (reconciled) return reconciled;

    const operatorRecovery = await this.completeOperatorResponseRecovery(
      session, inputs, operation, context);
    if (operatorRecovery) return operatorRecovery;

    const retryRecovery = await this.recompileForLostInvocation(
      session, inputs ?? {}, operation, context);
    if (retryRecovery) return retryRecovery;

    const restored = await this.heldPromptWithInputs(session, inputs, operation, context);
    if (restored) {
      if (session.status === "running") this.saveWithOperation(session, operation);
      return restored;
    }

    let prepared: PreparedRound;
    try {
      prepared = await this.prepareMissingPrompt(session, inputs, operation, context);
    } catch (error) {
      if (error instanceof OperationInterruptedError) throw error;
      if (error instanceof ProjectionCoverageError) {
        return this.stalledAfterCommit(
          session.sessionId, session, error.message,
          { code: "projection_incomplete", details: { coverage: error.coverage } },
          operation,
        );
      }
      if (error instanceof CompileFailureError) {
        return this.stalledAfterCommit(
          session.sessionId, session,
          `The compiler could not produce a prompt during unpause: ${error.message}. Call loopforge_resume to retry.`,
          undefined,
          operation,
        );
      }
      throw error;
    }
    return this.persistPrepared(
      session,
      {
        prompt: prepared.prompt,
        level: prepared.level,
        baseline: prepared.evidenceBaseline,
        snapshot: prepared.snapshot,
        stateFileContent: prepared.stateFileContent,
        warnings: prepared.warnings ?? [],
      },
      this.resumeWarnings(session, prepared.warnings),
      false,
      operation,
      context?.history,
    );
  }

  /** The boundary supplies the typed evaluation. Free-text parsing is
   *  deliberately not part of the round state machine. */
  private extractEvaluation(
    _output: string,
    preExtractedEval?: SelfEvaluation,
  ): SelfEvaluation | null {
    return preExtractedEval ?? null;
  }

  /** Execute the round transaction and apply its held-snapshot result.
   *  MUTATES: session.roundSnapshot */
  private async executeRoundTransaction(
    session: McpSession,
    selfEval: SelfEvaluation,
    normalizationDiagnostics?: SubmissionDiagnostic[],
    submittedFields?: string[],
    history?: CommittedHistory,
    operation?: OperationContext,
  ): Promise<{
    pr: RoundProcessResult;
    verificationFlags: VerificationFlag[];
    actualEvidence: MachineObservation[];
    replayed: boolean;
  }> {
    const snapshot = session.roundSnapshot;
    if (!snapshot) {
      throw new Error("No held round transaction — the submission boundary must reject this attempt.");
    }
    const completed = await this.driver(session.engine, session.loopId).complete({
      snapshot,
      loopId: session.loopId,
      maxRounds: session.maxRounds,
      lease: this.requireLease(session),
      ...(history ? { history } : {}),
      selfEval,
      entrypointTrust: session.entrypointTrust,
      normalizationDiagnostics,
      submittedFields,
      ...(operation
        ? {
            operation,
            // The lease and the control generation are revalidated at the
            // SYNCHRONOUS commit point, after the after-phase await.
            preCommitGuard: () => {
              operation.guardSession(session);
              this.requireLease(session);
            },
          }
        : {}),
    });
    const outcome = completed.outcome;
    const actualEvidence = completed.actualEvidence;
    session.roundSnapshot = outcome.snapshot;
    const pr = outcome.result;
    // Only a rejected/terminated attempt carries findings.
    const findings = pr.verificationFlags ?? [];
    const findingIds = this.governanceFindingIds(findings);

    if (pr.action === "reject") {
      const checkId = (pr.rejectionCheck ?? "").trim();
      if (!checkId) {
        throw new GovernanceWriteError(
          "governance_write_failed",
          "An enforcement rejection must name its check before it can be committed.",
        );
      }
      const written = this.appendGovernance(session, buildEnforcementRejectedEvent({
        loopId: session.loopId,
        branchId: outcome.snapshot.branchId,
        round: outcome.snapshot.round,
        attempt: outcome.snapshot.attempt,
        transactionId: outcome.snapshot.transactionId,
        checkId,
        reason: pr.enforcementReason ?? "enforcement rejection",
        notice: pr.rejectionPrompt ?? "",
        findingIds,
      }));
      if (written.status === "conflict") {
        throw new GovernanceWriteError(
          "governance_attempt_already_decided",
          `Attempt ${outcome.snapshot.round}.${outcome.snapshot.attempt} already has a different rejection decision.`,
        );
      }
      // The event is the durable rejection fact. There is no streak or
      // terminal counter to update.
    }

    return {
      pr,
      verificationFlags: findings,
      actualEvidence,
      replayed: completed.outcome.replayed,
    };
  }

  /** Build a rejection result: compile a retry prompt, persist, return.
   *  MUTATES: session.roundSnapshot, session.currentPrompt, session.currentLevel */
  private async buildRejectionResult(
    sessionId: string,
    session: McpSession,
    pr: RoundProcessResult,
    verificationFlags: VerificationFlag[],
    receiptBase: ReceiptBase,
    inputs?: InvocationInputs,
    operation?: OperationContext,
    /** v4.1.0: the refreshed post-write snapshot (includes this commit and
     *  the rejection governance event). */
    context?: PostWriteHistoryContext,
  ): Promise<AdvanceResult> {
    const rejectedSnapshot = session.roundSnapshot;
    if (!rejectedSnapshot) {
      throw new Error("A rejected attempt must keep its held transaction snapshot.");
    }
    // v4.0.3: persist the retry facts BEFORE compiling the retry prompt. A
    // compile failure (or a process restart) must not lose the attempt,
    // notice, findings or transient posture.
    const retryContext: RetryContext = {
      attempt: rejectedSnapshot.attempt + 1,
      rejectedAttempt: rejectedSnapshot.attempt,
      rejectionNotice: pr.rejectionPrompt ?? "",
      verificationFlags: [...verificationFlags],
      evidencePosture: pr.evidencePosture,
      rejectedAt: Date.now(),
    };
    session.roundSnapshot = { ...rejectedSnapshot, retryContext };
    operation?.guardSession(session);
    try {
      this.saveWithOperation(session, operation);
    } catch (error) {
      return this.stalledAfterCommit(
        sessionId,
        session,
        `The rejected attempt could not be persisted: ${String(error).slice(0, 300)}. ` +
        "Call loopforge_resume to retry; the rejection facts are still held in memory.",
        undefined,
        operation,
      );
    }
    // In-flight attempt findings are authority for THIS attempt, not
    // committed history: buildLoopRequest now projects them from retryContext.
    // v4.0.5: a same-round retry inherits the rejected prompt's instruction
    // unless the host supplied a new one for this submission.
    const inheritedInstruction = inputs?.currentUserInstruction ??
      rejectedSnapshot.promptArtifact?.currentUserInstruction;
    const retryRequest = buildLoopRequest(
      session,
      inheritedInstruction !== undefined
        ? { currentUserInstruction: inheritedInstruction }
        : undefined,
    );
    retryRequest.verification_flags = verificationFlags;
    retryRequest.rejection_notice = pr.rejectionPrompt ?? "";
    let preparedRetry: PreparedRound;
    try {
      preparedRetry = await this.driver(session.engine, session.loopId).prepareRetry(
        retryRequest,
        session.roundSnapshot,
        pr.rejectionPrompt ?? "",
        {
          ...(operation ? { operation } : {}),
          ...(context ? { history: context.history } : {}),
        },
      );
    } catch (error) {
      if (error instanceof OperationInterruptedError) throw error;
      if (error instanceof ProjectionCoverageError) {
        return this.stalledAfterCommit(
          sessionId, session, error.message,
          { code: "projection_incomplete", details: { coverage: error.coverage } },
          operation,
        );
      }
      if (error instanceof CompileFailureError) {
        return this.stalledAfterCommit(
          sessionId, session,
          `The retry prompt could not be compiled: ${error.message}. Call loopforge_resume to retry.`,
          undefined,
          operation,
        );
      }
      throw error;
    }
    operation?.guardSession(session);
    session.roundSnapshot = preparedRetry.snapshot;
    this.saveWithOperation(session, operation);
    // v4.1.7: publish the retry prompt's state file only after this save.
    const publication = await this.publishPreparedStateFile(
      session, this.stateFileFacts(preparedRetry), operation, context?.history);
    const effective = publication.prepared;
    const retryArtifact = effective.artifact ??
      effective.compileResponse?.prompt_artifact ?? null;
    return {
      sessionId,
      round: session.currentRound,
      ...this.heldHandle(session),
      ...this.transactionFacts(session),
      ...this.contextFacts(retryArtifact),
      prompt: effective.prompt,
      level: effective.level,
      agentOutcome: pr.agentOutcome,
      enforcementAction: "reject",
      evidencePosture: pr.evidencePosture,
      enforcementReason: pr.enforcementReason,
      warnings: [
        ...(effective.warnings ?? []),
        ...(publication.warning ? [publication.warning] : []),
      ],
      submission_receipt: this.buildReceipt(receiptBase, {
        disposition: "rejected",
        nextArtifact: retryArtifact,
        constraintsActiveAfter: null,
      }, context),
    };
  }

  /** v3.9.7: the workspace/state-dir facts shared by restore preflight and
   *  execution. The state directory is never part of the restored boundary. */
  private restoreContext(): {
    workspace: string;
    stateDir: string;
    exclude: (path: string) => boolean;
  } {
    try {
      return runtimeWorkspacePaths(process.cwd());
    } catch (error) {
      throw new RestoreFailure(
        "state_directory_invalid",
        `The runtime state paths could not be resolved: ${String(error)}`,
      );
    }
  }

  /** Execute the committed directive's restore, verify it, then compile the
   *  redo from the SAME baseline. The directive is never rewritten. */
  private async runRestoreAndPrepare(
    session: McpSession,
    directive: RecoveryDirective,
    extra: {
      verificationFlags?: ReadonlyArray<VerificationFlag>;
      /** v4.0.5: the explicit instruction for the redo prompt. Redo never
       *  inherits an older artifact's instruction. */
      inputs?: InvocationInputs;
      operation?: OperationContext;
      /** v4.1.0: the refreshed history that includes the committed directive. */
      history?: CommittedHistory;
    } = {},
  ): Promise<
    | { ok: true; restore: RestoreResult; prepared: PreparedRound }
    | { ok: false; result: AdvanceResult }
  > {
    const operation = extra.operation;
    const store = this.checkpointStoreFor?.(session.loopId);
    if (!store) {
      return {
        ok: false,
        result: this.restoreFailedResult(
          session,
          directive,
          "store_unavailable",
          "no workspace checkpoint store is attached to this runtime",
        ),
      };
    }
    const manifest = store.readManifest(directive.target.checkpoint_id);
    const ref = {
      checkpointId: directive.target.checkpoint_id,
      contentHash: directive.target.content_hash,
      role: directive.target.role,
      round: directive.target.round,
      roundId: directive.target.round_id,
      transactionId: directive.target.transaction_id,
      branchId: session.roundSnapshot?.branchId ?? rootBranchId(session.loopId),
      redoRound: directive.target.redo_round,
      createdAt: Date.now(),
    } satisfies CheckpointRef;
    const validated = validateCheckpointManifest(ref, manifest);
    if (!validated.ok) {
      return {
        ok: false,
        result: this.restoreFailedResult(
          session,
          directive,
          validated.reason,
          validated.detail,
        ),
      };
    }
    // v4.1.0: resolve the immutable boundary object BEFORE any workspace
    // mutation. A missing or tampered object fails closed here.
    let boundary;
    try {
      boundary = store.readBoundary(validated.manifest.boundaryHash);
    } catch (error) {
      return {
        ok: false,
        result: this.restoreFailedResult(
          session,
          directive,
          (error as { code?: string }).code === "boundary_corrupt"
            ? "boundary_corrupt"
            : "boundary_unavailable",
          String(error instanceof Error ? error.message : error),
        ),
      };
    }
    const redoRound = directive.target.redo_round;
    // In-memory only: the session stays running and keeps the lease through
    // the restore. The first persisted state is either the verified redo or an
    // explicit stalled session.
    session.currentRound = redoRound;
    session.roundSnapshot = undefined;
    session.status = "running";
    let restore: RestoreResult;
    try {
      const context = this.restoreContext();
      const timeoutMs = Math.max(60_000, getPolicy().evidence.timeout_ms);
      restore = await this.runWorkspace(operation, async () => {
        // Preflight is read-only and abortable: a pause/stop before the
        // destructive region can cancel the restore without touching files.
        const preflight = await preflightRestore({
          manifest: validated.manifest,
          boundary,
          workspace: context.workspace,
          store,
          stateDir: context.stateDir,
          exclude: context.exclude,
          ...(operation ? { signal: operation.signal, timeoutMs } : {}),
        });
        operation?.guardSession(session);
        // The destructive region is NOT abortable. File-by-file restore is
        // not atomic; interrupting it would strand a half-restored workspace
        // that a stopped loop can never retry. A stop waits for this bounded
        // region and is applied immediately after it.
        operation?.beginCriticalSection();
        try {
          const result = await executeRestore({
            preflight, backup: directive.backup,
            manifest: validated.manifest,
            boundary,
            workspace: context.workspace,
            store,
            directiveTransactionId: directive.transaction_id,
            loopId: session.loopId,
            boundaryStore: boundaryStoreFor(this.store, session.loopId),
            stateDir: context.stateDir,
            exclude: context.exclude,
            ...(operation ? { signal: operation.signal } : {}),
            ...(operation ? { timeoutMs } : {}),
          });
          // The redo's command trust baseline must describe the same restored
          // workspace that executeRestore just verified, before the workspace
          // mutex is released to another loop.
          result.entrypointTrust = captureEntrypointTrust(
            getPolicy(),
            context.workspace,
          );
          return result;
        } finally {
          operation?.endCriticalSection();
        }
      });
    } catch (error) {
      if (error instanceof OperationInterruptedError) throw error;
      if (operation &&
          (operation.controlIntent() === "pause" ||
           operation.controlIntent() === "lease_lost")) {
        // The control lane owns the session state now. A failed restore must
        // not overwrite it; no terminal decision was written.
        throw new OperationInterruptedError(
          "status",
          "The restore was superseded by a control decision.",
        );
      }
      if (operation?.controlIntent() === "stop" &&
          this.registry.get(session.sessionId) !== session) {
        // A stop that arrived before the destructive region was applied
        // immediately. The session is already stopped; report that state
        // instead of trying to persist a contradictory stalled document.
        return { ok: false, result: this.interruptedResult(session) };
      }
      return {
        ok: false,
        result: this.restoreFailedResult(
          session,
          directive,
          error instanceof RestoreFailure ? error.reasonCode : "restore_failed",
          String(error instanceof Error ? error.message : error),
          operation,
        ),
      };
    }
    if (operation?.controlIntent() === "stop") {
      // The restore completed, so the workspace is consistent with the
      // directive. Apply the stop that was deferred during the destructive
      // region. A failed terminal write keeps the loop resumable.
      let stopped = false;
      try {
        stopped = this.registry.finalizeDeferredStop(session);
      } catch {
        stopped = false;
      }
      session.pendingControl = undefined;
      if (!stopped && (session.status as McpSession["status"]) !== "stopped") {
        // The restore succeeded but the terminal decision could not be
        // written. Keep the loop resumable instead of pretending it stopped.
        session.status = "stalled";
        try {
          this.saveWithOperation(session, operation);
        } catch {
          // The store is unavailable; the next resume retries the save.
        }
      }
      return { ok: false, result: this.interruptedResult(session) };
    }
    operation?.guardSession(session);

    const request = buildLoopRequest(session, extra.inputs);
    if (extra.verificationFlags) {
      request.verification_flags = [...extra.verificationFlags];
    }
    let prepared: PreparedRound;
    try {
      prepared = await new RoundDriver(
        session.engine,
        this.store,
        this.checkpointStoreFor?.(session.loopId),
      ).prepare(
        request,
        session.loopId,
        redoRound,
        {
          branchId: directive.transaction_id,
          ...(session.operatorAcceptance
            ? { operatorAcceptance: session.operatorAcceptance }
            : {}),
          baseline: {
            observations: restore.baseline,
            ...(restore.baselineBoundary
              ? { boundary: restore.baselineBoundary }
              : {}),
            ...(restore.entrypointTrust
              ? { entrypointTrust: restore.entrypointTrust }
              : {}),
          },
          restore: {
            directiveTransactionId: directive.transaction_id,
            redoRound,
            verifiedAt: restore.verifiedAt,
          },
          operation,
          ...(extra.history ? { history: extra.history } : {}),
        },
      );
    } catch (error) {
      if (error instanceof OperationInterruptedError) throw error;
      return {
        ok: false,
        result: this.restoreFailedResult(
          session,
          directive,
          "prepare_failed",
          String(error instanceof Error ? error.message : error),
          operation,
        ),
      };
    }
    return { ok: true, restore, prepared };
  }

  /** Failed restore: the directive remains pending, no prompt exists, and the
   *  session is resumable. */
  private restoreFailedResult(
    session: McpSession,
    directive: RecoveryDirective,
    reasonCode: string,
    detail: string,
    operation?: OperationContext,
  ): AdvanceResult {
    const redoRound = directive.target.redo_round;
    session.currentRound = redoRound;
    session.roundSnapshot = undefined;
    session.status = "stalled";
    this.saveWithOperation(session, operation);
    return {
      sessionId: session.sessionId,
      round: redoRound,
      prompt: null,
      stopReason: "stalled",
      stopDetail:
        `Workspace restore failed (${reasonCode}). The rollback directive remains pending; ` +
        "call loopforge_resume to retry the same restore.",
      submissionError: {
        code: reasonCode === "restore_workspace_drift" ? "recovery_unavailable" : "restore_failed",
        details: {
          loopId: session.loopId,
          directive_transaction_id: directive.transaction_id,
          redo_round: redoRound,
          reason_code: reasonCode,
          detail,
        },
      },
    };
  }

  /** v2.10: Build a recovery result. The directive is already committed;
   *  LoopForge executes and verifies the restore, then compiles the redo from
   *  the verified baseline. A failed restore leaves the directive pending and
   *  the session stalled — no redo prompt is ever issued unverified. */
  private async buildRecoveryResult(
    sessionId: string,
    session: McpSession,
    pr: RoundProcessResult,
    receiptBase: ReceiptBase,
    inputs?: InvocationInputs,
    operation?: OperationContext,
    context?: PostWriteHistoryContext,
  ): Promise<AdvanceResult> {
    const directive = pr.recovery;
    if (!directive) {
      session.status = "stalled";
      this.saveWithOperation(session, operation);
      return {
        sessionId,
        round: session.currentRound,
        prompt: null,
        stopReason: "stalled",
        stopDetail: "A recovery directive was committed without a rollback record.",
      };
    }
    const newRound = directive.target.redo_round;
    logEvent("session_recovery", {
      sessionId,
      loopId: session.loopId,
      fromRound: session.currentRound,
      toRound: newRound,
      checkpointId: directive.target.checkpoint_id,
      skippedFiles: directive.skipped_files.length,
    });

    const recoveryFlags = pr.verificationFlags ?? [];
    const outcome = await this.runRestoreAndPrepare(session, directive, {
      verificationFlags: recoveryFlags,
      ...(inputs ? { inputs } : {}),
      operation,
      ...(context ? { history: context.history } : {}),
    });
    if (!outcome.ok) {
      return {
        ...outcome.result,
        agentOutcome: pr.agentOutcome,
        enforcementAction: "recovery",
        evidencePosture: pr.evidencePosture,
        enforcementReason: pr.reason ?? pr.enforcementReason,
        discardedDreams: receiptBase.discardedDreams ?? 0,
      };
    }
    const { restore, prepared } = outcome;
    operation?.guardSession(session);
    session.roundSnapshot = prepared.snapshot;
    session.entrypointTrust = prepared.entrypointTrust ?? session.entrypointTrust;
    this.saveWithOperation(session, operation);
    // v4.1.7: publish the redo prompt's state file only after this save.
    const publication = await this.publishPreparedStateFile(
      session, this.stateFileFacts(prepared), operation, context?.history);
    const effective = publication.prepared;
    const nextArtifact = effective.artifact ??
      effective.compileResponse?.prompt_artifact ?? null;

    return {
      sessionId,
      round: newRound,
      ...this.heldHandle(session),
      ...this.transactionFacts(session),
      ...this.contextFacts(nextArtifact),
      prompt: effective.prompt,
      level: effective.level,
      agentOutcome: pr.agentOutcome,
      enforcementAction: "recovery",
      evidencePosture: pr.evidencePosture,
      enforcementReason: pr.reason ?? pr.enforcementReason,
      discardedDreams: receiptBase.discardedDreams ?? 0,
      recovery: {
        backup: directive.backup, transaction_id: directive.transaction_id,
        reason: directive.reason,
        target_checkpoint_id: directive.target.checkpoint_id,
        redo_round: newRound,
        restore: {
          status: "verified",
          ...(restore.head ? { head: restore.head } : {}),
          ...(restore.previousHead ? { previous_head: restore.previousHead } : {}),
          ...(restore.safetyRef ? { safety_ref: restore.safetyRef } : {}),
          files_written: restore.filesWritten,
          files_deleted: restore.filesDeleted,
          verified_at: restore.verifiedAt,
        },
      },
      warnings: [
        ...(effective.warnings ?? []),
        ...(publication.warning ? [publication.warning] : []),
      ],
      submission_receipt: this.buildReceipt(receiptBase, {
        disposition: "recovery",
        nextArtifact,
        constraintsActiveAfter: null,
        // The SAME verified-restore fact the top-level recovery reports.
        restoreVerified: true,
      }, context),
    };
  }

  /** v4.1.0: the result of a mutation superseded by the control lane. Nothing
   *  was committed by this operation; the session state is the authority. */
  private interruptedResult(
    session: McpSession,
    stalled = false,
  ): AdvanceResult {
    if (stalled) {
      session.status = "stalled";
    }
    const status = session.status;
    return {
      sessionId: session.sessionId,
      round: session.currentRound,
      prompt: null,
      sessionStatus: status,
      stopDetail: status === "paused"
        ? "Session is paused; the operation was not committed. Call " +
          "loopforge_resume to continue."
        : status === "stopped"
          ? "Session is stopped; the operation was not committed."
          : "The operation was superseded by a control decision; " +
            "the loop state is unchanged. Call loopforge_resume to continue.",
    };
  }

  /** v4.1.0: workspace-mutating phases run under the process-wide mutex. */
  private runWorkspace<T>(
    operation: OperationContext | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    return operation ? operation.withWorkspace(fn) : fn();
  }

  /** v4.0.4: the ONE terminal stop-detail formatter. Live stop, termination,
   *  crash-recovered stop and resume-of-stopped read the same three fact
   *  blocks; a committed fact is described identically on every path. */
  private terminalFacts(
    pr: RoundProcessResult,
    reason: StopReason,
    selfEval: SelfEvaluation | null,
    committed: boolean,
  ): ResultFacts {
    return {
      agent: selfEval
        ? {
            outcome: effectiveOutcome(selfEval),
            shouldContinue: selfEval.should_continue,
            blocker: selfEval.blocker?.trim() || null,
          }
        : null,
      loopforge: {
        action: pr.action,
        loopStopReason: reason,
        enforcementReason: pr.enforcementReason ?? null,
      },
      machine: {
        posture: pr.evidencePosture ?? null,
        committed,
      },
    };
  }

  /** v4.0.4: the terminal result of an already-stopped loop, built from
   *  committed history. This is the ONE read path for `resume` of a stopped
   *  loop: it reports the committed `StopReason` and renders the same three
   *  fact blocks as a live stop. A loop with no committed stop round reports
   *  the session status and says so instead of inventing a reason. */
  stoppedLoopResult(
    loopId: string,
    currentRound: number,
    context?: HistoryContext,
  ): AdvanceResult {
    const history = context?.history ?? loadCommittedHistory(this.store, loopId);
    const cause = resolveTerminalCause(history);
    if (cause?.source === "governance") {
      const legacy = history.legacyRounds.length > 0
        ? `\n\nLegacy rounds are read-only: ${history.legacyRounds.map((round) => round.round).join(", ")}.`
        : "";
      return {
        sessionId: "",
        round: currentRound,
        prompt: null,
        stopReason: cause.reason,
        sessionStatus: "stopped",
        stopDetail:
          `Loop is stopped by committed governance decision (${cause.event.kind}).\n` +
          `- cause: ${cause.reason}\n` +
          `- event: ${cause.event.eventId} (sequence ${cause.event.eventSequence})\n` +
          `- round: ${cause.event.round}.${cause.event.attempt}` +
          legacy,
      };
    }
    if (history.legacyRounds.length > 0) {
      throw new LegacyHistoryError(
        loopId,
        history.legacyRounds.map((round) => round.round),
      );
    }
    if (cause?.source !== "committed_round") {
      return {
        sessionId: "",
        round: currentRound,
        prompt: null,
        sessionStatus: "stopped",
        stopDetail:
          "Loop is stopped; there is no committed terminal reason for this " +
          "loop (it may have been cancelled before a stop round committed).",
      };
    }
    const terminal = cause.view;
    const reason = cause.reason;
    return {
      sessionId: "",
      round: currentRound,
      prompt: null,
      stopReason: reason,
      sessionStatus: "stopped",
      stopDetail: renderResultFacts(
        this.terminalFacts(
          terminal.result as RoundProcessResult,
          reason,
          terminal.evaluation ?? null,
          true,
        ),
        "terminal",
      ).join("\n"),
      agentOutcome: terminal.agentOutcome,
      agentShouldContinue: terminal.evaluation?.should_continue,
      submission_receipt: deriveCommittedSubmissionView(
        terminal,
        history.rounds,
        history.directives,
      ),
    };
  }

  /** Build a stop result: persist stopped/stalled status, notify sinks.
   *  MUTATES: session.status, session.currentPrompt */
  private buildStopResult(
    sessionId: string,
    session: McpSession,
    pr: RoundProcessResult,
    /** v3.8.3: the reason AFTER the completion-truth guard (advanceUnlocked).
     *  Absent on the replay paths, which then read `pr.stopReason` directly. */
    guardedReason: StopReason | undefined,
    receiptBase: ReceiptBase,
    operation?: OperationContext,
    context?: PostWriteHistoryContext,
  ): AdvanceResult {
    const reason = guardedReason ?? pr.stopReason ?? "stalled";
    operation?.guardSession(session);
    session.status = reason === "stalled" ? "stalled" : "stopped";
    // v3.8.3: the in-flight trust baseline dies with the in-flight round.
    session.entrypointTrust = undefined;
    this.saveWithOperation(session, operation);
    void this.notifyTerminalOnce(session, reason);
    logEvent("session_end", { sessionId, loopId: session.loopId, stopReason: reason, round: session.currentRound });
    return {
      sessionId, round: session.currentRound,
      prompt: null, stopReason: reason,
      sessionStatus: session.status,
      agentOutcome: pr.agentOutcome,
      agentShouldContinue: receiptBase.selfEval.should_continue,
      // v4.0.6: the Agent's outcome/blocker are the report; LoopForge's
      // terminal reason is `stopReason`.
      // v4.0.4: `completed` no longer implies machine success; the three
      // fact blocks state the Agent report, the LoopForge decision and the
      // persisted posture separately.
      stopDetail: renderResultFacts(
        this.terminalFacts(pr, reason, receiptBase.selfEval, true),
        "terminal",
      ).join("\n"),
      evidencePosture: pr.evidencePosture,
      submission_receipt: this.buildReceipt(receiptBase, {
        disposition: "stopped",
        nextArtifact: null,
        constraintsActiveAfter: null,
      }, context),
    };
  }

  /** Compile the next round's prompt and advance the session.
   *  Includes the commit fence (pause/delete race guard) and context provider.
   *  MUTATES: session.currentRound, session.currentPrompt, session.currentLevel,
   *           session.evidenceBaseline, session.roundSnapshot */
  private async advanceToNextRound(
    sessionId: string,
    session: McpSession,
    pr: RoundProcessResult,
    receiptBase: ReceiptBase,
    inputs?: InvocationInputs,
    operation?: OperationContext,
    context?: PostWriteHistoryContext,
  ): Promise<AdvanceResult> {
    // M4 (v3.7.x): replay guard. The counter may already point past the
    // committed round when this continue is a REPLAY — after a crash or an
    // in-process exception between the round's commit and this compile, the
    // previous attempt already incremented currentRound but never compiled
    // the next round. An unconditional ++ would silently skip that round's
    // prompt and poison the vault sequence (see reconcileCommittedRound's
    // v2.14 counter guard — the live path must use the same judgement).
    // v4.1.0: the cursor and snapshot are published TOGETHER after prepare;
    // status can therefore observe (old cursor, old snapshot) or (new cursor,
    // new snapshot), never a mixed pair.
    const nextRound = (!session.roundSnapshot ||
        session.currentRound <= session.roundSnapshot.round)
      ? session.currentRound + 1
      : session.currentRound;
    // Commit fence (also covers direct lifecycle callers without an operation
    // context): a pause/stop before the compile tail must not compile a prompt.
    if (this.registry.get(sessionId) !== session || session.status !== "running") {
      return this.interruptedResult(session);
    }
    operation?.guardSession(session);

    // v4.0.5: a new round never inherits an earlier artifact's instruction;
    // only the explicit host input for this call travels.
    const request = buildLoopRequest(session, inputs, nextRound);
    let prepared: PreparedRound;
    try {
      prepared = await this.driver(session.engine, session.loopId).prepare(
        request,
        session.loopId,
        nextRound,
        {
          ...this.prepareOptions(session),
          operation,
          ...(context ? { history: context.history } : {}),
        },
      );
    } catch (error) {
      if (error instanceof OperationInterruptedError) throw error;
      // M4: a post-commit compile exception must not silently strand the
      // session between rounds. The round above already committed — publish
      // the cursor and turn the session into the same stalled state the
      // crash-recovery siblings use, so the agent gets a retryable result
      // instead of a raw -32603 with a mutated, unsaved session.
      logEvent("compile_failed", {
        loopId: session.loopId,
        round: nextRound,
        error: String(error),
      });
      session.currentRound = nextRound;
      if (error instanceof ProjectionCoverageError) {
        // v3.9.4: the failure is a projection code defect, not a work-quality
        // verdict. Keep the committed round held and surface the stable code.
        return this.stalledAfterCommit(
          sessionId,
          session,
          error.message,
          { code: "projection_incomplete", details: { coverage: error.coverage } },
          operation,
        );
      }
      if (error instanceof CompileFailureError) {
        return this.stalledAfterCommit(
          sessionId,
          session,
          `The round committed but the next prompt could not be compiled: ${error.message}. ` +
          `Call loopforge_resume to reconcile the commit and retry.`,
          undefined,
          operation,
        );
      }
      return this.stalledAfterCommit(
        sessionId,
        session,
        `RoundDriver.prepare threw after the round committed: ${String(error).slice(0, 300)}. ` +
        `The session is stalled with the committed round still held — call ` +
        `loopforge_resume to reconcile it and compile the next prompt.`,
        undefined,
        operation,
      );
    }
    // The commit fence after the async prepare: a pause/stop/lease loss while
    // the compile/evidence was in flight must not install a prompt.
    if (this.registry.get(sessionId) !== session || session.status !== "running") {
      return this.interruptedResult(session);
    }
    operation?.guardSession(session);
    // ATOMIC PUBLISH: no await between these assignments.
    session.currentRound = nextRound;
    session.roundSnapshot = prepared.snapshot;
    // v3.8.3: the round that just committed is history; the trust baseline
    // moves to the round being prepared now.
    session.entrypointTrust = prepared.entrypointTrust ?? session.entrypointTrust;
    try {
      this.saveWithOperation(session, operation);
    } catch (error) {
      // The compiled prompt still lives in memory; surface it as a stalled
      // result so a resume returns the held prompt rather than re-running
      // the committed round.
      logEvent("session_save_failed", {
        loopId: session.loopId,
        round: session.currentRound,
        error: String(error),
      });
      return this.stalledAfterCommit(
        sessionId,
        session,
        `The round committed but the session state could not be persisted: ${String(error).slice(0, 300)}. ` +
        `Resume the loop to recover the held prompt.`,
        undefined,
        operation,
      );
    }

    // v4.1.7: publish only after the save; a failed publication replaces the
    // prompt inline and swaps the handle.
    const publication = await this.publishPreparedStateFile(
      session, this.stateFileFacts(prepared), operation, context?.history);
    const effective = publication.prepared;
    policyMetrics.recordStrategy(session.loopId, effective.level);
    const compiled = effective.compileResponse;
    const nextArtifact = effective.artifact ??
      effective.compileResponse?.prompt_artifact ?? null;
    return {
      sessionId,
      round: session.currentRound,
      ...this.heldHandle(session),
      ...this.transactionFacts(session),
      ...this.contextFacts(nextArtifact),
      prompt: effective.prompt,
      level: effective.level,
      agentOutcome: pr.agentOutcome,
      warnings: [
        ...(effective.warnings ?? []),
        ...(publication.warning ? [publication.warning] : []),
      ],
      submission_receipt: this.buildReceipt(receiptBase, {
        disposition: "accepted",
        nextArtifact,
        constraintsActiveAfter: compiled?.constraints_active ?? null,
        constraintsRetiredAfter: compiled?.constraints_retired ?? null,
      }, context),
    };
  }

  /** M4: mark a session stalled after its round committed but the next
   *  prompt could not be prepared/persisted. v4.0.0: the committed snapshot is
   *  NOT a held prompt, so this result carries no handle; the Agent must call
   *  `loopforge_resume`, which reconciles the commit and compiles the next
   *  prompt. Re-submitting an old handle can never resurrect the old round. */
  /** v4.1.5: a fail-closed operator-assistance state. The session stalls and
   *  the caller gets the stable assistance code instead of a projection code. */
  private stalledForAssistance(
    session: McpSession,
    detail: string,
    requestId: string,
    reasonCode: string,
    operation?: OperationContext,
  ): AdvanceResult {
    session.status = "stalled";
    try {
      this.saveWithOperation(session, operation);
    } catch (error) {
      logEvent("session_save_failed", {
        loopId: session.loopId,
        round: session.currentRound,
        error: String(error),
      });
    }
    return {
      sessionId: session.sessionId,
      round: session.currentRound,
      prompt: null,
      stopReason: "stalled",
      stopDetail: detail,
      submissionError: {
        code: "assistance_unavailable",
        details: { request_id: requestId, reason_code: reasonCode },
      },
    };
  }

  private stalledAfterCommit(
    sessionId: string,
    session: McpSession,
    detail: string,
    projectionError?: AdvanceResult["projectionError"],
    operation?: OperationContext,
  ): AdvanceResult {
    session.status = "stalled";
    try {
      this.saveWithOperation(session, operation);
    } catch (error) {
      logEvent("session_save_failed", {
        loopId: session.loopId,
        round: session.currentRound,
        error: String(error),
      });
    }
    return {
      sessionId,
      round: session.currentRound,
      prompt: null,
      stopReason: "stalled",
      stopDetail: detail,
      ...(projectionError ? { projectionError } : {}),
    };
  }

  private async advanceUnlocked(
    sessionId: string,
    output: string,
    preExtractedEval?: SelfEvaluation,
    normalizationDiagnostics?: SubmissionDiagnostic[],
    submittedFields?: string[],
    inputs?: InvocationInputs,
    operation?: OperationContext,
    /** v4.1.0: the request's ONE pre-write history snapshot. */
    context?: HistoryContext,
  ): Promise<AdvanceResult> {
    // ── 1. Validate session ──────────────────────────────────────────────
    // The handle identity (including the exact transaction attempt) was
    // already validated by SessionManager before its queue and lease
    // heartbeat. This lifecycle owns the round state machine, not a second
    // anchor rule.
    const session = this.registry.get(sessionId);
    if (!session) {
      return {
        sessionId,
        round: 0,
        prompt: null,
        submissionError: {
          code: "session_not_found",
          details: {
            detail:
              "No session exists with this ID. It may have expired, been " +
              "deleted, or never existed.",
          },
        },
      };
    }
    if (session.status !== "running" && session.status !== "stalled") {
      return {
        sessionId,
        round: session.currentRound,
        prompt: null,
        sessionStatus: session.status,
        stopDetail:
          `Session is ${session.status}. Use loopforge_resume to restart a ` +
          "paused session, or loopforge_start for a new task.",
      };
    }
    // v3.9.7: a pending rollback directive with no verified redo snapshot
    // means the workspace is (or may be) mid-restore. Ordinary work must not
    // be evaluated against it. Resume completes the restore first.
    // v4.0.1: this is the ONE pre-commit history read of the advance path; the
    // before facts and the evaluation coordinator share it.
    const history = context?.history ??
      loadCommittedHistory(this.store, session.loopId);
    // v4.0.9 crash matrix: a terminal event is authoritative even when the
    // session save that followed it never ran. A submission must never
    // commit another round after it; report the committed terminal cause.
    if (history.governance.valid && history.governance.terminal) {
      return {
        ...this.stoppedLoopResult(session.loopId, session.currentRound, context),
        sessionId,
      };
    }
    if (!history.governance.valid) {
      return {
        sessionId,
        round: session.currentRound,
        prompt: null,
        sessionStatus: "stalled",
        stopDetail:
          "The governance projection is incomplete; advancing is blocked. " +
          (history.governance.invalidReason ?? "unsupported governance state."),
        submissionError: {
          code: "projection_incomplete",
          details: {
            reason_code: "governance_projection_incomplete",
            detail: history.governance.invalidReason ?? "unsupported governance state",
          },
        },
      };
    }
    const pending = history.pendingDirective;
    if (pending?.recovery &&
        (session.roundSnapshot?.restore?.directiveTransactionId !==
          pending.recovery.transaction_id ||
         session.roundSnapshot.round !== pending.recovery.target.redo_round)) {
      return {
        sessionId,
        round: session.currentRound,
        prompt: null,
        stopReason: "stalled",
        submissionError: {
          code: "restore_pending",
          details: {
            loopId: session.loopId,
            directive_transaction_id: pending.recovery.transaction_id,
            redo_round: pending.recovery.target.redo_round,
            detail:
              "A pending restore must be completed by loopforge_resume before work can be submitted.",
          },
        },
      };
    }
    // A committed rejection is a decision, not a hint. If the held attempt
    // already has one and the session has not moved to its retry, resubmitting
    // the old handle must be refused. A crash between the event and the retry
    // snapshot lands in resume's governance_recovery_incomplete state; the
    // refusal names the exits that work there.
    const decided = this.decidedAttemptGuard(session, history);
    if (decided) return decided;
    // A stalled compiler preparation is retryable against the same held
    // round. Format errors never set this status; they return before advance.
    if (session.status === "stalled") {
      session.status = "running";
    }

    // ── 2. Extract self-evaluation ───────────────────────────────────────
    const extracted = this.extractEvaluation(output, preExtractedEval);
    if (!extracted) {
      return {
        sessionId,
        round: session.currentRound,
        ...this.heldHandle(session),
        prompt: null,
        submissionError: {
          code: "evaluation_invalid",
          details: {
            detail:
              "A structured evaluation object is required. Resubmit the same " +
              "submissionHandle with the required fields named by the tool schema.",
          },
        },
        stopDetail:
          "A structured evaluation object is required. Resubmit the same " +
          "submissionHandle with outcome and should_continue.",
      };
    }
    const selfEval = extracted;

    // ── 3. Execute round transaction ─────────────────────────────────────
    // Capture the before facts from the shared compile window BEFORE the
    // transaction commits (a replay sees the same window: rounds < R).
    const beforeFacts = this.beforeFactsFor(session, history);
    // v4.1.4: captured before the transaction replaces the held snapshot.
    const discardedDreams = session.roundSnapshot?.dreams.length ?? 0;
    let tx;
    try {
      tx = await this.executeRoundTransaction(
        session,
        selfEval,
        normalizationDiagnostics,
        submittedFields,
        history,
        operation,
      );
    } catch (error) {
      if (error instanceof LeaseFenceError ||
          error instanceof SessionLeaseConflictError) {
        // The commit fence is the write authority. A pause/delete race or a
        // cross-process takeover must return a state result, not leak a raw
        // storage error after evidence work.
        const status = session.status as McpSession["status"];
        return {
          sessionId,
          round: session.currentRound,
          prompt: null,
          sessionStatus: status,
          ...(status === "paused"
            ? {}
            : {
                submissionError: {
                  code: "lease_conflict" as const,
                  details: {
                    reason_code: "lease_conflict",
                    detail: "Another process owns this loop; resume it there.",
                  },
                },
              }),
          stopDetail: status === "paused"
            ? "Session is paused; the round was not committed."
            : "Another process owns this loop; the round was not committed.",
        };
      }
      throw error;
    }
    const receiptSnapshot = session.roundSnapshot;
    if (!receiptSnapshot) {
      throw new Error("The committed round transaction disappeared before the receipt was built.");
    }
    // v4.0.3: a REPLAYED commit is reported from its committed payload, not
    // from the new submission that happened to carry the same identity.
    const receiptSelfEval = tx.replayed
      ? receiptSnapshot.evaluation ?? selfEval
      : selfEval;
    const receiptBase: ReceiptBase = {
      snapshot: receiptSnapshot,
      selfEval: receiptSelfEval,
      pr: tx.pr,
      actualEvidence: tx.replayed
        ? (receiptSnapshot.afterEvidence ?? [])
        : tx.actualEvidence,
      diagnostics: tx.replayed
        ? (receiptSnapshot.normalizationDiagnostics ?? [])
        : (receiptSnapshot.normalizationDiagnostics ??
          normalizationDiagnostics ?? []),
      submittedFields: tx.replayed
        ? (receiptSnapshot.submittedFields ?? [])
        : (receiptSnapshot.submittedFields ?? submittedFields ?? []),

      recoveryDirective: beforeFacts.recoveryDirective,
      replayed: tx.replayed,
      discardedDreams,
    };

    // ── 4. Route disposition ─────────────────────────────────────────────
    // The round (and any rejection/termination event) is committed. From here
    // every further write is a separate step, so the control lane may have
    // superseded this operation while the evidence await was running.
    operation?.guardSession(session);
    // EXACTLY ONE post-write refresh feeds the receipt, guidance, retry/next
    // compile and terminal projection.
    const postContext = refreshHistoryContext(
      this.store,
      context ?? loadHistoryContext(this.store, session.loopId),
    );
    if (tx.pr.action === "reject") {
      return this.buildRejectionResult(
        sessionId, session, tx.pr, tx.verificationFlags, receiptBase, inputs,
        operation, postContext);
    }

    // ── v2.10/v3.9.6: recovery directive (machine or agent) ───────────────
    if (tx.pr.action === "recovery") {
      return this.buildRecoveryResult(
        sessionId, session, tx.pr, receiptBase, inputs, operation, postContext);
    }

    // Accepted rounds advance the before-snapshot baseline. Rejected rounds
    // retain the original baseline so their retry remains zero-commit.

    // v4.1.4: the stop reason is a pure declaration mapping in the
    // coordinator, so it is already correct at the point it is reported.
    const finalizedReason = tx.pr.stopReason;

    if (tx.pr.action === "stop") {
      return this.buildStopResult(
        sessionId, session, tx.pr, finalizedReason, receiptBase, operation,
        postContext);
    }

    // ── 5. Continue — compile next round ─────────────────────────────────
    return this.advanceToNextRound(
      sessionId, session, tx.pr, receiptBase, inputs, operation, postContext,
    );
  }

  /** v3.9.6: Agent-initiated recovery. The Agent selects the target; this
   *  method only validates it against committed facts, records the rollback
   *  directive and compiles the redo. It never runs ordinary verification or
   *  enforcement on the abandoned work. */
  async recover(
    sessionId: string,
    recovery: RecoveryRequest,
    inputs?: InvocationInputs,
    operation?: OperationContext,
    context?: HistoryContext,
  ): Promise<AdvanceResult> {
    const session = this.registry.get(sessionId);
    if (!session) {
      return {
        sessionId,
        round: 0,
        prompt: null,
        submissionError: {
          code: "session_not_found",
          details: { detail: "No session exists with this ID." },
        },
      };
    }
    if (session.status !== "running" && session.status !== "stalled") {
      return {
        sessionId,
        round: session.currentRound,
        prompt: null,
        sessionStatus: session.status,
        stopDetail: `Session is ${session.status}.`,
      };
    }
    if (!getPolicy().engine.agent_recovery_enabled) {
      return {
        sessionId,
        round: session.currentRound,
        prompt: null,
        submissionError: {
          code: "recovery_disabled",
          details: { policy: "engine.agent_recovery_enabled" },
        },
      };
    }

    // The handle identity (including the exact transaction attempt) was
    // validated by SessionManager before its queue and lease heartbeat.
    const held = session.roundSnapshot;

    // Pending directive first: one directive is the record, so a repeated
    // request never reads a new target and never commits a second directive.
    const pending = await this.completePendingRecovery(
      session, inputs, operation, context);
    if (pending) return pending;

    if (held?.kind !== "evaluation" || held.round !== session.currentRound) {
      return {
        sessionId,
        round: session.currentRound,
        prompt: null,
        submissionError: {
          code: "recovery_invalid",
          details: {
            reason_code: "no_held_evaluation",
            detail: "recovery requires a held evaluation prompt for the current round",
          },
        },
      };
    }

    const requestHistory = context?.history ??
      loadCommittedHistory(this.store, session.loopId);
    const found = findCheckpointRef({
      entries: requestHistory.entries,
      views: requestHistory.rounds,
      held,
      checkpointId: recovery.target_checkpoint_id,
    });
    if (!found.ok) {
      return {
        sessionId,
        round: session.currentRound,
        ...this.heldHandle(session),
        ...this.transactionFacts(session),
        prompt: null,
        submissionError: {
          code: found.code,
          details: {
            target_checkpoint_id: recovery.target_checkpoint_id,
            reason_code: found.reason,
            detail: found.detail,
            current_round: session.currentRound,
          },
        },
      };
    }
    const ref = found.ref;
    const store = this.checkpointStoreFor?.(session.loopId);
    if (!store) {
      return {
        sessionId,
        round: session.currentRound,
        ...this.heldHandle(session),
        ...this.transactionFacts(session),
        prompt: null,
        submissionError: {
          code: "recovery_unavailable",
          details: {
            target_checkpoint_id: recovery.target_checkpoint_id,
            reason_code: "store_unavailable",
            detail: "no workspace checkpoint store is attached to this runtime",
          },
        },
      };
    }
    const manifest = store.readManifest(ref.checkpointId);
    const validated = validateCheckpointManifest(ref, manifest);
    if (!validated.ok) {
      return {
        sessionId,
        round: session.currentRound,
        ...this.heldHandle(session),
        ...this.transactionFacts(session),
        prompt: null,
        submissionError: {
          code: validated.code,
          details: {
            target_checkpoint_id: recovery.target_checkpoint_id,
            reason_code: validated.reason,
            detail: validated.detail,
          },
        },
      };
    }
    // v4.1.0: the target boundary object is read once and used by the
    // preflight, the directive's skipped-file facts and the later restore.
    let targetBoundary;
    try {
      targetBoundary = store.readBoundary(validated.manifest.boundaryHash);
    } catch (error) {
      return {
        sessionId,
        round: session.currentRound,
        ...this.heldHandle(session),
        ...this.transactionFacts(session),
        prompt: null,
        submissionError: {
          code: "recovery_unavailable",
          details: {
            target_checkpoint_id: recovery.target_checkpoint_id,
            reason_code: (error as { code?: string }).code === "boundary_corrupt"
              ? "boundary_corrupt"
              : "boundary_unavailable",
            detail: String(error instanceof Error ? error.message : error),
          },
        },
      };
    }

    return this.runWorkspace(operation, async () => {
      // Keep the original lease and guard while reusing the already held workspace lock.
      const heldOperation = operation ? { ...operation, withWorkspace: async <T>(fn: () => Promise<T>) => fn() } : undefined;
      let backup: import("../protocol.js").WorkspaceCheckpointManifest;
      // Deep preflight BEFORE the directive: an invalid target must leave no
      // directive and no session cursor change.
      try {
        const context = this.restoreContext();
        await preflightRestore({
          manifest: validated.manifest,
          boundary: targetBoundary,
          workspace: context.workspace,
          store,
          ...(context.stateDir ? { stateDir: context.stateDir } : {}),
          exclude: context.exclude,
          ...(operation
            ? {
                signal: operation.signal,
                timeoutMs: Math.max(60_000, getPolicy().evidence.timeout_ms),
              }
            : {}),
        });
        backup = await store.capture({ round: held.round, role: "mid", cwd: context.workspace,
          fullBackup: true, exclude: context.exclude, signal: operation?.signal });
        verifyBackupIndex(backup, store);
        await verifyBlobs(backup, store.readBoundary(backup.boundaryHash), store);
        operation?.guardSession(session);
      } catch (error) {
        if (error instanceof OperationInterruptedError) throw error;
        return {
          sessionId,
          round: session.currentRound,
          ...this.heldHandle(session),
          ...this.transactionFacts(session),
          prompt: null,
          submissionError: {
            code: "recovery_unavailable",
            details: {
              target_checkpoint_id: recovery.target_checkpoint_id,
              reason_code: error instanceof RestoreFailure
                ? error.reasonCode
                : "preflight_failed",
              detail: String(error instanceof Error ? error.message : error),
            },
          },
        };
      }

      const target = {
        checkpoint_id: ref.checkpointId,
        content_hash: ref.contentHash,
        role: ref.role,
        round: ref.round,
        round_id: ref.roundId,
        transaction_id: ref.transactionId,
        redo_round: ref.redoRound,
      };
      const abandoned = requestHistory.rounds.filter(
        (view) => view.round >= ref.redoRound,
      );
      const directiveTransactionId = deriveTransactionId({
        kind: "rollback",
        branchId: held.branchId ?? rootBranchId(session.loopId),
        roundId: held.roundId,
        attempt: 1,
        promptHash: held.promptArtifact?.promptHash,
        recovery: {
          target,
          reason: recovery.reason,
          abandonedRounds: abandoned.map((view) => view.round),
          memoryPatch: recovery.memory_patch,
        },
      });
      const completed = await new RoundDriver(
        session.engine,
        this.store,
        store,
      ).completeRecovery({
        snapshot: held,
        loopId: session.loopId,
        lease: this.requireLease(session),
        history: requestHistory,
        recovery: deriveRecoveryDirective({
          backup: { checkpointId: backup.checkpointId, contentHash: backup.contentHash },
          backupBoundary: store.readBoundary(backup.boundaryHash),
          reason: recovery.reason,
          transactionId: directiveTransactionId,
          targetRef: ref,
          targetBoundary,
          abandonedRounds: abandoned,
          memoryPatch: recovery.memory_patch,
        }),
        ...(operation
          ? {
              operation,
              preCommitGuard: () => {
                operation.guardSession(session);
                this.requireLease(session);
              },
            }
          : {}),
      });
      const directive = completed.outcome.snapshot.recovery;
      if (!directive) {
        return this.restoreFailedResult(
          session,
          {
            reason: recovery.reason,
            target,
            backup: { checkpointId: backup.checkpointId, contentHash: backup.contentHash },
            skipped_files: [],
            abandoned_rounds: abandoned.map((view) => view.round),
            memory_patch: recovery.memory_patch,
            transaction_id: directiveTransactionId,
          },
          "directive_unavailable",
          "the committed rollback directive could not be read back",
          operation,
        );
      }
      // The directive is committed: exactly ONE post-write refresh feeds the
      // redo compile and the recovery receipt. A destructive restore follows,
      // so this read is the final full verification of the authoritative
      // segments.
      const postContext = refreshHistoryContext(
        this.store,
        context ?? loadHistoryContext(this.store, session.loopId, { verify: true }),
        { verify: true },
      );
      return this.restoreAndPrepareRedo(
        session, directive, inputs, heldOperation, postContext);
    });
  }

  /** Execute the committed directive's restore and return the redo prompt. */
  private async restoreAndPrepareRedo(
    session: McpSession,
    directive: RecoveryDirective,
    inputs?: InvocationInputs,
    operation?: OperationContext,
    context?: HistoryContext,
  ): Promise<AdvanceResult> {
    // v4.1.4: the held round's dreams are abandoned by the committed
    // directive; capture the count before the redo snapshot replaces it.
    const discardedDreams = session.roundSnapshot?.dreams.length ?? 0;
    const outcome = await this.runRestoreAndPrepare(session, directive, {
      ...(inputs ? { inputs } : {}),
      operation,
      ...(context ? { history: context.history } : {}),
    });
    if (!outcome.ok) {
      return { ...outcome.result, discardedDreams };
    }
    const { restore, prepared } = outcome;
    operation?.guardSession(session);
    const result = await this.persistPrepared(
      session,
      {
        prompt: prepared.prompt,
        level: prepared.level,
        baseline: prepared.evidenceBaseline,
        ...(prepared.entrypointTrust
          ? { entrypointTrust: prepared.entrypointTrust }
          : {}),
        snapshot: prepared.snapshot,
        stateFileContent: prepared.stateFileContent,
        warnings: prepared.warnings ?? [],
      },
      undefined,
      true,
      operation,
      context?.history,
    );
    return {
      ...result,
      discardedDreams,
      recovery: {
        backup: directive.backup,
        transaction_id: directive.transaction_id,
        reason: directive.reason,
        target_checkpoint_id: directive.target.checkpoint_id,
        redo_round: directive.target.redo_round,
        restore: {
          status: "verified",
          ...(restore.head ? { head: restore.head } : {}),
          ...(restore.previousHead ? { previous_head: restore.previousHead } : {}),
          ...(restore.safetyRef ? { safety_ref: restore.safetyRef } : {}),
          files_written: restore.filesWritten,
          files_deleted: restore.filesDeleted,
          verified_at: restore.verifiedAt,
        },
      },
    };
  }

  /** Core cycle entry used by SessionManager.advance after the queue + lease
   *  dance: validate → extract → execute transaction → route disposition
   *  → advance to next round (continue) or return terminal result.
   *  v4.0.0: the submission identity (the exact held transaction) is validated
   *  by SessionManager before its queue and lease heartbeat. This entry point
   *  owns the round state machine and does not re-check anchors. */
  async advance(
    sessionId: string,
    output: string,
    preExtractedEval?: SelfEvaluation,
    normalizationDiagnostics?: SubmissionDiagnostic[],
    submittedFields?: string[],
    /** v4.0.5: invocation input for the prompt compiled after this submission. */
    inputs?: InvocationInputs,
    operation?: OperationContext,
    context?: HistoryContext,
  ): Promise<AdvanceResult> {
    try {
      return await this.advanceUnlocked(
        sessionId,
        output,
        preExtractedEval,
        normalizationDiagnostics,
        submittedFields,
        inputs,
        operation,
        context,
      );
    } catch (error) {
      if (error instanceof OperationInterruptedError) {
        const session = this.registry.get(sessionId);
        if (session) return this.interruptedResult(session);
      }
      throw error;
    }
  }

  /** v4.1.0: terminal sinks run at most once per live session. A stop race
   *  (manual stop vs enforcement termination) must not deliver two terminal
   *  events for one loop. */
  notifyTerminalOnce(session: McpSession, stopReason: string): Promise<void> {
    if (session.terminalNotified) return Promise.resolve();
    session.terminalNotified = true;
    const notification = this.notifyTerminal(session, stopReason)
      .catch(() => {
        // A sink failure must not change the terminal decision.
      })
      .finally(() => {
        this.pendingTerminalNotifications.delete(notification);
      });
    this.pendingTerminalNotifications.add(notification);
    return notification;
  }

  /** Shutdown drain: wait for terminal notifications already handed to sinks. */
  async flushTerminalNotifications(): Promise<void> {
    await Promise.allSettled([...this.pendingTerminalNotifications]);
  }

  /** Write back loop knowledge to long-term memory.
   *  Uses shared base builder from policy.ts. Called when a loop terminates. */
  async notifyTerminal(
    session: McpSession,
    stopReason: string,
  ): Promise<void> {
    if (this.terminalSinks.size === 0) return;
    const views = loadCommittedHistory(this.store, session.loopId).rounds;
    const lastView = views.length > 0 ? views[views.length - 1] : undefined;
    const event: LoopTerminalEvent = {
      loopId: session.loopId,
      task: session.task,
      // v4.1.4: `stopReason` is the ONE terminal verdict; `completed` is the
      // Agent's success stop having passed the round gate, never a machine
      // success verdict. The posture is the last committed observation.
      evidencePosture: lastView?.evidencePosture ?? null,
      stopReason: stopReason as LoopTerminalEvent["stopReason"],
      roundCursor: session.currentRound,
      committedRounds: views.length,
      lastEvaluation: lastView?.evaluation ?? undefined,
    };
    await Promise.allSettled(
      [...this.terminalSinks].map((sink) => Promise.resolve(sink(event))),
    );
  }
}
