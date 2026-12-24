/** Schema-versioned round transaction shared by Runtime and MCP.
 *
 * A logical round has one deterministic roundId. Rejected attempts keep the
 * same identity and before snapshot; only accepted decisions are committed to
 * feedback storage. The committed feedback embeds the decision so replay after
 * a process crash is idempotent.
 */

import { newSources, validSources } from "./round-sources.js";
import { createHash } from "node:crypto";
import type { LoopStore, VaultEntry } from "./loop-store.js";
import { deriveObservationDeltas, observationVersionIssue } from "./evidence-provider.js";
import type { ObservationDelta } from "./evidence-provider.js";
import type {
  CheckpointRef,
  CompiledRoundFacts,
  EvidencePosture,
  LoopMemoryPatch,
  MachineObservation,
  OperatorAcceptance,
  PromptArtifact,
  RecoveryDirective,
  RecoveryTarget,
  SelfEvaluation,
  SubmissionDiagnostic,
  VerificationFlag,
  WorkspaceCheckpointManifest,
} from "./protocol.js";
import {
  EVIDENCE_POSTURE_CAPS,
  rollbackEvidencePosture,
} from "./evidence-posture.js";
import {
  RoundCoordinator,
  type RoundProcessResult,
} from "./round-coordinator.js";
import { logEvent } from "./observability.js";
import { isRecord } from "./token-utils.js";
import { EvaluationContractError } from "./errors.js";
import {
  PROMPT_ARTIFACT_SCHEMA_VERSION,
  isPromptContextMode,
  isPromptContextReason,
} from "./protocol.js";
import type { PromptContextMode, PromptContextReason } from "./protocol.js";
import { promptContextPairIssue } from "./context-boundary.js";
import {
  deriveLoopMemory,
  evaluationMemoryBase,
  isLoopMemoryPatchStructure,
  LOOP_MEMORY_LIMITS,
  validateLoopMemoryPatch,
} from "./loop-memory.js";
import { evaluationContractIssues, successClaimConflict } from "./self-eval.js";
import { loadCommittedHistory } from "./history.js";
import { policyMetrics } from "./policy-metrics.js";
import type { LeaseToken } from "./lease.js";
import { SessionLeaseConflictError, VaultRoundCommitStore } from "./storage.js";
import type { RoundCommitStore } from "./storage.js";
import { transactionIdentityIssue } from "./transaction-identity.js";
import {
  lazyGitObservationData,
  runtimeFingerprintsOf,
} from "./workspace-boundary.js";
import type { BoundaryResolver } from "./workspace-boundary.js";

/** v3.9.7: schema 5 adds the transaction before-image, explicit mid-round
 *  checkpoints and the redo restore marker. v4.0.3: schema 7 requires the
 *  persisted `EvidencePosture` on every result and adds the transient
 *  `RetryContext`. v4.0.4: schema 8 embeds the schema-10 PromptArtifact
 *  (`fresh_invocation`) and the renamed `SelfEvaluation.agent_stop_reason`.
 *  v4.0.6: schema 9 is a BREAKING shape break — the committed evaluation
 *  carries a required `outcome`, one claims channel (`cr-`/`rci-`) and
 *  `round_contract.supersedes`; `success`,
 *  `agent_stop_reason`, `contract_transition`, `tests_reported`,
 *  `criterion_claims` and `contract_item_claims` are gone. Every earlier
 *  version is reported as legacy by `legacyTransactionRounds`; there is no
 *  compatibility migration.
 *
 *  v4.1.0: schema 11 is a BREAKING storage break — evidence observations
 *  persist a content-addressed `boundaryHash` instead of the inline Git
 *  fingerprint map. Older transaction/observation versions are reported as
 *  legacy and never decoded.
 *  v4.1.1: schema 12 removes the contract binding snapshot; the immutable
 *  Operator acceptance carries binding metadata.
 *  v4.1.2: schema 13 makes `memory_patch` required on every committed
 *  evaluation and on every rollback directive, and replaces the optional
 *  `context_request` with the conditional `next_context`.
 *  v4.1.4: schema 14 replaces the aggregated evidence posture with pure
 *  observations and adds the held round's `dreams`.
 *  Schema 16 binds a rollback to its pre-restore backup. Schema 17 carries
 *  the held identity, ordered originals and Dream references. Earlier versions are
 *  reported as legacy; there is no migration. */
export const ROUND_TRANSACTION_SCHEMA_VERSION = 17 as const;

/** Maximum distinct mid-round checkpoints one transaction may reference. */
export const MAX_MID_CHECKPOINTS_PER_TRANSACTION = 32;

/** The root branch identity for every loop. */
export function rootBranchId(loopId: string): string {
  return `loop:${loopId}:branch:root`;
}

/** v3.9.6: deterministic transaction identity. The logical round identity is
 *  still `roundId`; this id prevents a deep redo from replaying an abandoned
 *  commit at the same numeric round. */
export function deriveTransactionId(input: {
  kind: "evaluation" | "rollback";
  branchId: string;
  roundId: string;
  attempt: number;
  promptHash?: string;
  inputDigest?: string;
  /** Only a revision within the same held context replaces a prior identity. */
  replaces?: string;
  recovery?: {
    target: RecoveryTarget;
    reason: string;
    /** Directive facts that distinguish two rollbacks of the same
     *  target/reason (stable, sorted, never arbitrary object order). The
     *  normalized memory patch is part of the identity (v4.1.1). */
    abandonedRounds?: number[];
    memoryPatch?: import("./protocol.js").LoopMemoryPatch;
  };
}): string {
  const payload = [
    input.kind,
    input.branchId,
    input.roundId,
    String(input.attempt),
    input.promptHash ?? "",
    input.kind === "rollback" && input.recovery
      ? [
          input.recovery.target.checkpoint_id,
          input.recovery.target.content_hash,
          String(input.recovery.target.redo_round),
          input.recovery.reason,
          input.recovery.target.transaction_id,
          (input.recovery.abandonedRounds ?? []).join(","),
          JSON.stringify(input.recovery.memoryPatch ?? null),
        ].join("\n")
      : "",
  ].join("\n");
  const hash = createHash("sha256").update(payload);
  if (input.kind === "evaluation" && input.inputDigest) {
    hash.update("\ninputs:").update(input.inputDigest);
  }
  if (input.kind === "evaluation" && input.replaces) {
    hash.update("\nreplaces:").update(input.replaces);
  }
  return `tx-${hash.digest("hex").slice(0, 24)}`;
}

/** v3.8: the closed set of machine-observation statuses. */
const OBSERVATION_STATUSES = [
  "observed", "passed", "failed", "timeout", "unavailable", "error", "aborted",
] as const;

export type RoundTransactionPhase =
  | "prepared"
  | "prompted"
  | "evaluated"
  | "rejected"
  | "committed"
  | "terminated";

/** v4.0.3: the transient facts a held retry needs, attached to the REJECTED
 *  snapshot before the retry prompt is compiled.
 *
 *  It is in-flight transaction state, never committed history: a rejected
 *  attempt writes no Vault entry, and the retry commit clears this context
 *  together with the evaluation/result of the rejected attempt. Keeping it on
 *  the held snapshot (rather than only in the process that produced the
 *  rejection) is what lets `loopforge_resume`/a stalled retry still know the
 *  attempt number, rejection notice, findings and transient posture.
 *
 *  `attempt` is the attempt the NEXT compile/submission uses — it equals
 *  `rejectedAttempt + 1`. */
export interface RetryContext {
  /** The next attempt; equals `rejectedAttempt + 1`. */
  attempt: number;
  rejectedAttempt: number;
  /** The round gate's protected rejection notice. */
  rejectionNotice: string;
  /** Findings from the rejected attempt — authority for the retry, never for
   *  committed history. */
  verificationFlags: VerificationFlag[];
  /** The rejected attempt's transient evidence posture. It is rendered only
   *  as "not committed" and never enters the Vault, Loop Memory or a gate. */
  evidencePosture: EvidencePosture;
  rejectedAt: number;
}

export interface RoundTransactionSnapshot {
  /** Exact accepted texts and author references, carried across all attempts. */
  sources: import("./protocol.js").RoundSources;
  schemaVersion: typeof ROUND_TRANSACTION_SCHEMA_VERSION;
  /** v3.9.6: the transaction's branch. The root branch is
   *  `loop:<loopId>:branch:root`; a rollback directive's transactionId names
   *  the child branch used by its redo and all later transactions. */
  branchId: string;
  /** v3.9.6: stable identity of this transaction. `roundId` remains the
   *  logical round; `transactionId` distinguishes a redo from an abandoned
   *  commit at the same numeric round. */
  transactionId: string;
  /** v3.9.6: evaluations are normal work rounds; rollbacks are directives
   *  that abandon a round without claiming work. */
  kind: "evaluation" | "rollback";
  roundId: string;
  loopId: string;
  round: number;
  attempt: number;
  phase: RoundTransactionPhase;
  beforeEvidence: MachineObservation[];
  afterEvidence?: MachineObservation[];
  evaluation?: SelfEvaluation;
  /** v4.0.1: the immutable operator surface, carried byte-identically on every
   *  evaluation transaction and rollback directive. A same-round redo may
   *  replace the numeric round slot, so the fact must travel with each durable
   *  document rather than existing only on the root. */
  operatorAcceptance?: OperatorAcceptance;
  /** v4.0.1: the compile facts that produced this evaluation. Absent on a
   *  rollback directive. */
  compiled?: CompiledRoundFacts;
  /** v3.9.6: committed rollback directive facts (rollback kind only). */
  recovery?: RecoveryDirective;
  result?: RoundProcessResult;
  /** v4.0.3: transient retry facts. Present only on a rejected attempt or its
   *  held retry prompt; never on a committed transaction, a directive or a
   *  terminated attempt. It is cleared before the retry commit. */
  retryContext?: RetryContext;
  /** v4.1.4: the Agent's dreams for THIS held round, in submission order.
   *  They are normalized patches applied beside the round: folds at
   *  `(round, 1, k)`, before the evaluation at `(round, 2)`. A new round
   *  starts with `[]`; retry/recompile spreads preserve them; a rollback
   *  directive always commits `[]` (a recovery abandons the round's dreams). */
  dreams: LoopMemoryPatch[];
  /** v4.1.5: the answered Operator Assistance exchanges this held round's
   *  prompt carried, in reference order. References only — the Vault
   *  assistance records remain the authority. A new round starts with `[]`;
   *  a rollback directive commits `[]` (the redo does not inherit them). */
  operatorAssistanceRequestIds: string[];
  /** v3.9.1: every lossy normalization decision for this submission. Saved
   *  with the transaction; strict boundary failures never reach here. */
  normalizationDiagnostics?: SubmissionDiagnostic[];
  /** v3.9.1: the known evaluation paths present in the raw submission. The
   *  receipt uses this manifest; unknown paths live in diagnostics only. */
  submittedFields?: string[];
  /** v3.9.7: the automatic transaction before-image. Required when the
   *  before-phase Git boundary was observed and materialized. */
  beforeCheckpoint?: CheckpointRef;
  /** v3.9.7: explicit machine fact when the automatic before-image failed.
   *  The round may continue; it is simply not a recovery target. */
  beforeCheckpointError?: {
    code: string;
    detail: string;
    at: number;
  };
  /** v3.9.7: Agent-created mid-round savepoints, creation order, capped. */
  checkpoints?: CheckpointRef[];
  /** v3.9.7: only on the redo transaction. Proves this round's before state
   *  was produced by a verified restore of the named directive. The target
   *  checkpoint id/hash live only in the directive. */
  restore?: {
    directiveTransactionId: string;
    redoRound: number;
    verifiedAt: number;
  };
  createdAt: number;
  updatedAt: number;
  /** Exact prompt delivered for the current attempt. */
  promptArtifact?: PromptArtifact;
}

export interface RoundTransactionInput {
  snapshot: RoundTransactionSnapshot;
  maxRounds: number;
  /** The owner+epoch the commit store must verify inside its write lock. */
  lease: LeaseToken;
  /** The pre-commit history loaded by the advance path. Absent for direct
   *  callers, which let the round coordinator load it. */
  history?: import("./history.js").CommittedHistory;
  selfEval: SelfEvaluation;
  /** Trusted round-start entrypoint fingerprints for the posture's
   *  `entrypointChanged` fact. */
  entrypointTrust?: Record<string, string>;
  /** Normalization metadata carried into the evaluated snapshot. */
  normalizationDiagnostics?: SubmissionDiagnostic[];
  submittedFields?: string[];
  actualEvidence: MachineObservation[];
}

export interface RoundTransactionOutcome {
  snapshot: RoundTransactionSnapshot;
  result: RoundProcessResult;
  /** true when a prior committed decision was replayed from the vault. */
  replayed: boolean;
}

/** v3.9.6: a first-class rollback directive. `snapshot` is the held
 *  evaluation snapshot of the abandoned round; `recovery.transaction_id` is
 *  both the directive transaction and the child branch identity. */
export interface RecoveryTransactionInput {
  snapshot: RoundTransactionSnapshot;
  loopId: string;
  recovery: RecoveryDirective;
  actualEvidence: MachineObservation[];
  /** See RoundTransactionInput. */
  lease: LeaseToken;
  /** v4.1.2: the request-phase snapshot, so the directive's memory patch is
   *  validated against its real base without a second history read. */
  history?: import("./history.js").CommittedHistory;
}

/** v3.8/v3.9.1: The round's observation delta (before → after). Each entry
 *  carries raw before/after references; Git's `changedFiles` is the only
 *  file-change fact and is null when the pair cannot be compared. DERIVED,
 *  never persisted: the transaction stores only the two factual observation
 *  collections, and every reader (gates, metrics, git-motion series, replay,
 *  audit) consumes this one derivation. */
export function deriveRoundObservationDelta(
  before: MachineObservation[],
  after: MachineObservation[],
): ObservationDelta[] {
  return deriveObservationDeltas(before, after);
}

/** The boundary resolver a coordinator's read-back uses. */
export function storeBoundaryResolver(
  store: Pick<LoopStore, "readBoundary">,
  loopId: string,
): BoundaryResolver {
  return {
    read: (hash) => store.readBoundary(loopId, hash),
  };
}

/** v3.8: The schema version stamped on a persisted transaction envelope, or
 *  null when the value is not a transaction envelope at all. Used to surface
 *  legacy documents explicitly instead of letting them vanish from history. */
export function transactionSchemaVersionOf(value: unknown): number | null {
  if (!isRecord(value)) return null;
  return typeof value.schemaVersion === "number" ? value.schemaVersion : null;
}

export function makeRoundId(loopId: string, round: number): string {
  if (!Number.isInteger(round) || round < 1) {
    throw new Error(`Invalid round number: ${round}`);
  }
  return `loop:${loopId}:round:${round}`;
}

export function prepareRoundTransaction(
  loopId: string,
  round: number,
  beforeEvidence: MachineObservation[],
  promptArtifact?: PromptArtifact,
  opts: {
    branchId?: string;
    operatorAcceptance?: OperatorAcceptance;
    compiled?: CompiledRoundFacts;
    kind?: "evaluation";
    beforeCheckpoint?: CheckpointRef;
    beforeCheckpointError?: { code: string; detail: string; at: number };
  } = {},
): RoundTransactionSnapshot {
  const now = Date.now();
  const roundId = makeRoundId(loopId, round);
  const branchId = opts.branchId ?? rootBranchId(loopId);
  const kind = opts.kind ?? "evaluation";
  const observedGit = beforeEvidence.some((observation) =>
    observation.kind === "git" && observation.status === "observed");
  // A direct library caller may have no checkpoint store attached. The
  // schema-5 invariant still records the explicit machine fact.
  const beforeCheckpointError = opts.beforeCheckpointError ??
    (observedGit && !opts.beforeCheckpoint
      ? {
          code: "store_unavailable",
          detail: "no workspace checkpoint store was attached to this prepare",
          at: now,
        }
      : undefined);
  return {
    schemaVersion: ROUND_TRANSACTION_SCHEMA_VERSION,
    sources: newSources(loopId, branchId, round),
    branchId,
    transactionId: deriveTransactionId({
      kind,
      branchId,
      roundId,
      attempt: 1,
      promptHash: promptArtifact?.promptHash,
      inputDigest: promptArtifact?.inputDigest,
    }),
    kind,
    roundId,
    loopId,
    round,
    attempt: 1,
    phase: promptArtifact ? "prompted" : "prepared",
    beforeEvidence,
    // v4.1.4: a fresh round (prepare/redo/missing prompt) starts with no
    // dreams. Only the shared held-snapshot spread adds them afterwards.
    dreams: [],
    // v4.1.5: a new round starts with no operator-assistance references.
    operatorAssistanceRequestIds: [],
    ...(opts.beforeCheckpoint ? { beforeCheckpoint: opts.beforeCheckpoint } : {}),
    ...(beforeCheckpointError ? { beforeCheckpointError } : {}),
    ...(opts.operatorAcceptance
      ? { operatorAcceptance: opts.operatorAcceptance }
      : {}),
    ...(opts.compiled ? { compiled: opts.compiled } : {}),
    createdAt: now,
    updatedAt: now,
    promptArtifact,
  };
}

/** Attach the next prompt attempt to a rejected logical round without changing
 * its identity or evidence baseline. Evaluation fields belong to the previous
 * attempt and are cleared before the Agent receives the retry prompt. */
export function prepareRejectedAttempt(
  rejected: RoundTransactionSnapshot,
  promptArtifact: PromptArtifact,
  compiled?: CompiledRoundFacts,
  operatorAcceptance?: OperatorAcceptance,
): RoundTransactionSnapshot {
  if (rejected.phase !== "rejected") {
    throw new Error(`Cannot retry transaction in phase ${rejected.phase}`);
  }
  if (promptArtifact.roundId !== rejected.roundId) {
    throw new Error(
      `Retry prompt identity mismatch: ${promptArtifact.roundId} !== ${rejected.roundId}`,
    );
  }
  if (promptArtifact.attempt !== rejected.attempt + 1) {
    throw new Error(
      `Retry prompt attempt mismatch: ${promptArtifact.attempt} !== ${rejected.attempt + 1}`,
    );
  }
  if (rejected.retryContext) {
    if (rejected.retryContext.rejectedAttempt !== rejected.attempt ||
        rejected.retryContext.attempt !== promptArtifact.attempt) {
      throw new Error(
        "Retry context identity does not match the rejected attempt",
      );
    }
  }
  const transactionId = deriveTransactionId({
    kind: rejected.kind,
    branchId: rejected.branchId,
    roundId: rejected.roundId,
    attempt: promptArtifact.attempt,
    promptHash: promptArtifact.promptHash,
    inputDigest: promptArtifact.inputDigest,
  });
  // The round-start before-image is the SAME workspace state across attempts;
  // only its owning transaction identity changes. Mid-round savepoints belong
  // to the rejected attempt and are not carried into the retry.
  const beforeCheckpoint = rejected.beforeCheckpoint
    ? { ...rejected.beforeCheckpoint, transactionId }
    : undefined;
  return {
    ...rejected,
    transactionId,
    ...(beforeCheckpoint ? { beforeCheckpoint } : {}),
    ...(rejected.beforeCheckpointError
      ? { beforeCheckpointError: rejected.beforeCheckpointError }
      : {}),
    ...(rejected.restore ? { restore: rejected.restore } : {}),
    ...(compiled !== undefined
      ? { compiled }
      : rejected.compiled
        ? { compiled: rejected.compiled }
        : {}),
    ...(operatorAcceptance !== undefined
      ? { operatorAcceptance }
      : rejected.operatorAcceptance
        ? { operatorAcceptance: rejected.operatorAcceptance }
        : {}),
    attempt: promptArtifact.attempt,
    phase: "prompted",
    afterEvidence: undefined,
    evaluation: undefined,
    result: undefined,
    checkpoints: undefined,
    // v4.1.5: the retry prompt's answered operator exchanges are the ones its
    // artifact carries, in reference order.
    operatorAssistanceRequestIds: [
      ...(promptArtifact.operatorAssistanceRequestIds ?? []),
    ],
    // The rejected attempt's diagnostics were returned in its receipt; the
    // retry has not submitted a new payload yet.
    normalizationDiagnostics: undefined,
    submittedFields: undefined,
    promptArtifact,
    updatedAt: Date.now(),
  };
}

/** v4.0.5: re-bind a held RETRY prompt to a newly compiled artifact for the
 *  SAME logical round and attempt. This is not a new attempt: attempt, round,
 *  before evidence, retry facts, restore marker and branch stay byte-identical;
 *  only the prompt-derived identity (artifact, prompt hash, transaction id and
 *  the owning ids on checkpoints) changes.
 *
 *  Context preservation is enforced here, not by convention:
 *  - the artifact identity must equal the held identity;
 *  - an invocation-recovery recompile must be
 *    `fresh_invocation / invocation_recovery`;
 *  - every other recompile must keep the held mode and reason exactly.
 *
 *  Evaluation/result fields of the rejected attempt are cleared before the
 *  Agent receives the new prompt, exactly like `prepareRejectedAttempt`. */
export function rebindHeldPrompt(
  held: RoundTransactionSnapshot,
  artifact: PromptArtifact,
  compiled?: CompiledRoundFacts,
  operatorAcceptance?: OperatorAcceptance,
): RoundTransactionSnapshot {
  if (held.phase !== "prompted" || !held.promptArtifact) {
    throw new Error(`Cannot recompile a prompt in phase ${held.phase}`);
  }
  if (artifact.roundId !== held.roundId) {
    throw new Error(
      `Held prompt identity mismatch: ${artifact.roundId} !== ${held.roundId}`,
    );
  }
  if (artifact.round !== held.round || artifact.attempt !== held.attempt) {
    throw new Error(
      "Held prompt round/attempt mismatch: a recompile must keep the same " +
      `round/attempt (${artifact.round}/${artifact.attempt} !== ` +
      `${held.round}/${held.attempt})`,
    );
  }
  const previous = held.promptArtifact;
  if (artifact.contextReason === "invocation_recovery") {
    if (artifact.contextMode !== "fresh_invocation") {
      throw new Error(
        "invocation_recovery requires a fresh_invocation recompile",
      );
    }
  } else if (
    previous.contextMode !== "fresh_invocation" &&
    artifact.contextMode !== "fresh_invocation" &&
    artifact.invocationStartRound !== previous.invocationStartRound
  ) {
    throw new Error(
      "A held-prompt recompile must keep the invocation start: " +
      `${previous.invocationStartRound} !== ${artifact.invocationStartRound}`,
    );
  } else if (
    artifact.contextMode !== previous.contextMode ||
    artifact.contextReason !== previous.contextReason
  ) {
    throw new Error(
      "A held-prompt recompile must preserve the context boundary: " +
      `${previous.contextMode}/${previous.contextReason} !== ` +
      `${artifact.contextMode}/${artifact.contextReason}`,
    );
  }
  // The same held prompt can recur after a dream or instruction A → B → A.
  // Bind an actual revision to the identity it replaces, not just the final
  // bytes. Exact reproduction keeps the ID; a fresh invocation recovery has
  // its own boundary. No revision log, counter or prior prompt is retained.
  const sameBoundary = artifact.contextMode === previous.contextMode &&
    artifact.contextReason === previous.contextReason;
  const unchanged = sameBoundary && artifact.inputDigest === previous.inputDigest &&
    artifact.promptHash === previous.promptHash &&
    artifact.stateHash === previous.stateHash &&
    artifact.currentUserInstruction === previous.currentUserInstruction;
  const transactionId = unchanged ? held.transactionId : deriveTransactionId({
    kind: held.kind,
    branchId: held.branchId,
    roundId: held.roundId,
    attempt: artifact.attempt,
    promptHash: artifact.promptHash,
    inputDigest: artifact.inputDigest,
    replaces: sameBoundary ? held.transactionId : undefined,
  });
  const beforeCheckpoint = held.beforeCheckpoint
    ? { ...held.beforeCheckpoint, transactionId }
    : undefined;
  const checkpoints = held.checkpoints
    ? held.checkpoints.map((item) => ({ ...item, transactionId }))
    : undefined;
  return {
    ...held,
    transactionId,
    ...(beforeCheckpoint ? { beforeCheckpoint } : {}),
    ...(checkpoints ? { checkpoints } : {}),
    ...(compiled !== undefined
      ? { compiled }
      : held.compiled
        ? { compiled: held.compiled }
        : {}),
    ...(operatorAcceptance !== undefined
      ? { operatorAcceptance }
      : held.operatorAcceptance
        ? { operatorAcceptance: held.operatorAcceptance }
        : {}),
    phase: "prompted",
    afterEvidence: undefined,
    evaluation: undefined,
    result: undefined,
    // v4.1.5: a held recompile carries the exchanges its artifact carries.
    operatorAssistanceRequestIds: [
      ...(artifact.operatorAssistanceRequestIds ?? []),
    ],
    normalizationDiagnostics: undefined,
    submittedFields: undefined,
    promptArtifact: artifact,
    updatedAt: Date.now(),
  };
}


function isNonNegativeInteger(value: unknown): boolean {
  return Number.isInteger(value) && (value as number) >= 0;
}

function isVerificationFlag(value: unknown): value is VerificationFlag {
  if (!isRecord(value)) return false;
  // `severity` and `check` are the structural facts every consumer keys on.
  // `field`/`detail` are present on every runtime-generated flag but are
  // optional here so an older committed flag shape does not make the whole
  // round unreadable.
  return (value.severity === "info" || value.severity === "warn" ||
      value.severity === "error") &&
    typeof value.check === "string" &&
    (value.field === undefined || typeof value.field === "string") &&
    (value.detail === undefined || typeof value.detail === "string") &&
    (value.ref === undefined || typeof value.ref === "string");
}

/** v4.1.4: structural validation of the persisted observation posture. A
 *  committed round without a well-formed posture is a HARD break — it is not
 *  committed history and is reported as legacy, never silently re-derived. */
export function isEvidencePosture(value: unknown): value is EvidencePosture {
  if (!isRecord(value)) return false;
  if (!Number.isInteger(value.round) || (value.round as number) < 1) return false;
  if (value.kind !== "evaluation" && value.kind !== "rollback") return false;

  const workspace = value.workspace;
  if (!isRecord(workspace) ||
      (workspace.status !== "observed" && workspace.status !== "unknown" &&
        workspace.status !== "not_applicable") ||
      !isNonNegativeInteger(workspace.changedPathCount) ||
      !(workspace.headMoved === null || typeof workspace.headMoved === "boolean")) {
    return false;
  }

  if (!Array.isArray(value.providers) ||
      value.providers.length > EVIDENCE_POSTURE_CAPS.providers) return false;
  for (const provider of value.providers) {
    if (!isRecord(provider) ||
        typeof provider.providerId !== "string" ||
        (provider.kind !== "git" && provider.kind !== "custom") ||
        !(OBSERVATION_STATUSES as readonly string[]).includes(String(provider.status))) {
      return false;
    }
  }

  if (!Array.isArray(value.commands) ||
      value.commands.length > EVIDENCE_POSTURE_CAPS.commands) return false;
  for (const command of value.commands) {
    if (!isRecord(command) ||
        typeof command.commandId !== "string" ||
        !(OBSERVATION_STATUSES as readonly string[]).includes(String(command.status)) ||
        typeof command.required !== "boolean" ||
        !(command.exitCode === null ||
          (typeof command.exitCode === "number" && Number.isInteger(command.exitCode))) ||
        !(command.entrypointChanged === null ||
          typeof command.entrypointChanged === "boolean")) {
      return false;
    }
  }

  const drift = value.interRoundDrift;
  if (!isRecord(drift)) return false;
  if (drift.status === "observed") {
    if (!isNonNegativeInteger(drift.changedFileCount) ||
        !stringArray(drift.changedFiles) ||
        drift.changedFiles.length > 50 ||
        (drift.previousRound !== null &&
          !isNonNegativeInteger(drift.previousRound))) return false;
  } else if (drift.status === "unknown") {
    if (!["previous_after_missing", "current_before_missing", "boundary_unknown"]
      .includes(String(drift.reason))) return false;
  } else if (drift.status === "not_applicable") {
    if (!["first_round", "recovery_baseline", "rollback", "git_not_observed"]
      .includes(String(drift.reason))) return false;
  } else {
    return false;
  }
  if (value.kind === "rollback" &&
      (drift.status !== "not_applicable" || drift.reason !== "rollback")) {
    return false;
  }

  const omitted = value.omitted;
  if (!isRecord(omitted) ||
      !isNonNegativeInteger(omitted.providers) ||
      !isNonNegativeInteger(omitted.commands)) return false;

  if (value.kind === "rollback") {
    // A directive abandons work; it never carries evaluation evidence.
    if (workspace.status !== "not_applicable" ||
        workspace.changedPathCount !== 0 ||
        workspace.headMoved !== null ||
        value.providers.length > 0 ||
        value.commands.length > 0 ||
        omitted.providers !== 0 ||
        omitted.commands !== 0) return false;
  }
  return true;
}

/** v4.0.3: structural validation of the transient retry context. It is only
 *  legal on a rejected attempt or its held retry prompt. */
export function isRetryContext(value: unknown): value is RetryContext {
  if (!isRecord(value)) return false;
  if (!Number.isInteger(value.attempt) || (value.attempt as number) < 2) return false;
  if (!Number.isInteger(value.rejectedAttempt) ||
      (value.rejectedAttempt as number) < 1) return false;
  if ((value.attempt as number) !== (value.rejectedAttempt as number) + 1) return false;
  if (typeof value.rejectionNotice !== "string") return false;
  if (!Array.isArray(value.verificationFlags) ||
      !value.verificationFlags.every(isVerificationFlag)) return false;
  if (!isEvidencePosture(value.evidencePosture)) return false;
  if ((value.evidencePosture as EvidencePosture).kind !== "evaluation") return false;
  if (typeof value.rejectedAt !== "number") return false;
  return true;
}

export function isProcessResult(value: unknown): value is RoundProcessResult {
  if (!isRecord(value)) return false;
  // Every committed decision carries a well-formed Agent outcome (null only
  // for a rollback directive) and the one observation posture. Findings exist
  // only on a rejected/terminated attempt, so they are no
  // longer required; when present they must be well formed.
  const outcome = value.agentOutcome;
  const validOutcome = outcome === null || outcome === "success" ||
    outcome === "partial" || outcome === "failed" || outcome === "blocked";
  return ["continue", "stop", "reject", "recovery"].includes(
    String(value.action),
  ) && validOutcome &&
    (value.verificationFlags === undefined ||
      (Array.isArray(value.verificationFlags) &&
        value.verificationFlags.every(isVerificationFlag))) &&
    isEvidencePosture(value.evidencePosture);
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isCriterionBinding(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.criterion === "string" &&
    stringArray(value.verify_with);
}

function isOperatorAcceptance(value: unknown): value is OperatorAcceptance {
  if (!isRecord(value)) return false;
  if (typeof value.task !== "string" ||
      !stringArray(value.success_criteria) ||
      !stringArray(value.hard_constraints)) {
    return false;
  }
  // v4.1.1: the Operator bindings are immutable acceptance metadata; a
  // malformed shape makes the transaction undecodable (fail closed).
  if (value.criterion_bindings !== undefined &&
      (!Array.isArray(value.criterion_bindings) ||
        !value.criterion_bindings.every(isCriterionBinding))) {
    return false;
  }
  return true;
}

function isCheckpointRole(value: unknown): value is "before" | "mid" {
  return value === "before" || value === "mid";
}

function isCompiledRoundFacts(value: unknown): value is CompiledRoundFacts {
  if (!isRecord(value)) return false;
  return typeof value.task === "string" &&
    typeof value.goalId === "string" &&
    stringArray(value.constraintsActive) &&
    stringArray(value.constraintsRetired);
}

const CHECKPOINT_ID_RE = /^ck-[a-f0-9]{24}$/;
const CONTENT_HASH_RE = /^[a-f0-9]{64}$/;

function isCheckpointRef(value: unknown): value is CheckpointRef {
  if (!isRecord(value)) return false;
  if (typeof value.checkpointId !== "string" ||
      !CHECKPOINT_ID_RE.test(value.checkpointId)) return false;
  if (typeof value.contentHash !== "string" ||
      !CONTENT_HASH_RE.test(value.contentHash)) return false;
  if (!isCheckpointRole(value.role)) return false;
  if (!Number.isInteger(value.round) || (value.round as number) < 1) return false;
  if (typeof value.roundId !== "string" || value.roundId.length === 0) return false;
  if (typeof value.transactionId !== "string" || value.transactionId.length === 0) return false;
  if (typeof value.branchId !== "string" || value.branchId.length === 0) return false;
  if (!Number.isInteger(value.redoRound) || (value.redoRound as number) < 1) return false;
  if (typeof value.createdAt !== "number") return false;
  return true;
}

function isRecoveryTarget(value: unknown): value is RecoveryTarget {
  if (!isRecord(value)) return false;
  if (typeof value.checkpoint_id !== "string" ||
      !CHECKPOINT_ID_RE.test(value.checkpoint_id)) return false;
  if (typeof value.content_hash !== "string" ||
      !CONTENT_HASH_RE.test(value.content_hash)) return false;
  if (!isCheckpointRole(value.role)) return false;
  if (!Number.isInteger(value.round) || (value.round as number) < 1) return false;
  if (typeof value.round_id !== "string" || value.round_id.length === 0) return false;
  if (typeof value.transaction_id !== "string" || value.transaction_id.length === 0) return false;
  if (!Number.isInteger(value.redo_round) || (value.redo_round as number) < 1) return false;
  return true;
}

export function isRecoveryDirective(value: unknown): value is RecoveryDirective {
  if (!isRecord(value)) return false;
  if (typeof value.reason !== "string" ||
      typeof value.transaction_id !== "string" ||
      value.transaction_id.length === 0) {
    return false;
  }
  if (!isRecoveryTarget(value.target)) return false;
  if (!isRecord(value.backup) ||
      typeof value.backup.checkpointId !== "string" || !CHECKPOINT_ID_RE.test(value.backup.checkpointId) ||
      typeof value.backup.contentHash !== "string" || !/^[a-f0-9]{64}$/.test(value.backup.contentHash)) return false;
  if (!stringArray(value.skipped_files)) return false;
  if (!Array.isArray(value.abandoned_rounds) ||
      !value.abandoned_rounds.every((item) => Number.isInteger(item))) {
    return false;
  }
  // v4.1.2: a committed directive always carries its patch, and a recovery
  // patch is upsert-only. `{}` is a legal no-op.
  if (!isLoopMemoryPatchStructure(value.memory_patch)) return false;
  if (((value.memory_patch as { remove?: string[] }).remove?.length ?? 0) > 0) {
    return false;
  }
  return true;
}

function isBeforeCheckpointError(
  value: unknown,
): value is { code: string; detail: string; at: number } {
  if (!isRecord(value)) return false;
  return typeof value.code === "string" &&
    typeof value.detail === "string" &&
    typeof value.at === "number";
}

function isRestoreMarker(
  value: unknown,
): value is { directiveTransactionId: string; redoRound: number; verifiedAt: number } {
  if (!isRecord(value)) return false;
  return typeof value.directiveTransactionId === "string" &&
    value.directiveTransactionId.length > 0 &&
    Number.isInteger(value.redoRound) &&
    (value.redoRound as number) >= 1 &&
    typeof value.verifiedAt === "number";
}

function parseMachineObservations(
  value: unknown,
  resolver?: BoundaryResolver,
): MachineObservation[] | null {
  if (!Array.isArray(value)) return null;
  const observations: MachineObservation[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    if (
      typeof item.providerId !== "string" ||
      (item.kind !== "git" && item.kind !== "command" && item.kind !== "custom") ||
      (item.phase !== "before" && item.phase !== "after") ||
      typeof item.startedAt !== "number" ||
      typeof item.finishedAt !== "number" ||
      !(OBSERVATION_STATUSES as readonly string[]).includes(String(item.status)) ||
      !Array.isArray(item.files) ||
      !item.files.every((file) => typeof file === "string") ||
      !isRecord(item.data)
    ) return null;
    // v3.9.1/v4.1.0: Git observations moved to schema 3 (content-addressed
    // boundary reference); command/custom observations remain schema 1. Custom
    // observation data is opaque — it never carries a progress fact. ONE
    // judgment is shared with legacyTransactionRounds, so the parser can never
    // reject a round the reporter does not report (or the reverse).
    if (observationVersionIssue(
      item.kind, item.schemaVersion, item.data, item.status)) {
      return null;
    }
    if (item.kind === "git" && item.status === "observed") {
      const data = item.data;
      if (!Array.isArray(data.dirty) ||
          !data.dirty.every((file) => typeof file === "string") ||
          (data.head !== undefined && typeof data.head !== "string") ||
          data.coverage !== "tracked_and_non_ignored_untracked") {
        return null;
      }
      // Two legal schema-3 shapes: an inline runtime map (a library caller
      // before encoding) and a persisted boundary reference. Everything else
      // is a hard break.
      const runtime = runtimeFingerprintsOf(data);
      if (runtime) {
        if (data.boundaryHash !== undefined &&
            (typeof data.boundaryHash !== "string" ||
             !/^[a-f0-9]{64}$/.test(data.boundaryHash))) return null;
        observations.push(item as unknown as MachineObservation);
        continue;
      }
      if (typeof data.boundaryHash !== "string" ||
          !/^[a-f0-9]{64}$/.test(data.boundaryHash)) return null;
      const decoded = {
        ...(item as unknown as MachineObservation),
        data: lazyGitObservationData({
          dirty: [...data.dirty as string[]],
          ...(typeof data.head === "string" ? { head: data.head } : {}),
          coverage: "tracked_and_non_ignored_untracked",
          boundaryHash: data.boundaryHash,
          ...(resolver ? { resolver } : {}),
        }),
      } as unknown as MachineObservation;
      observations.push(decoded);
      continue;
    }
    observations.push(item as unknown as MachineObservation);
  }
  return observations;
}

/** Parse a persisted snapshot without trusting arbitrary vault data.
 *
 *  A persisted Git observation is a schema-3 boundary reference; the returned
 *  runtime observation exposes `data.fingerprints` as a lazy getter backed by
 *  `resolver`. Passing no resolver is legal (the snapshot envelope itself is
 *  fully valid) — a consumer that reads the fingerprint map then fails closed
 *  with `boundary_unavailable` instead of receiving an empty boundary. */
export function parseRoundTransactionSnapshot(
  value: unknown,
  resolver?: BoundaryResolver,
): RoundTransactionSnapshot | null {
  if (!isRecord(value)) return null;
  if (value.schemaVersion !== ROUND_TRANSACTION_SCHEMA_VERSION) return null;
  if (value.kind !== "evaluation" && value.kind !== "rollback") return null;
  // v4.1.4: the held round's dreams are a REQUIRED array, capped per round,
  // and every patch must satisfy the DREAM operation ceiling (64). A rollback
  // directive abandons the held round and must carry none, or a recovery
  // baseline would inherit a branch the Agent no longer holds.
  if (!Array.isArray(value.dreams) ||
      value.dreams.length > LOOP_MEMORY_LIMITS.maxDreamsPerRound ||
      !value.dreams.every((patch) =>
        isLoopMemoryPatchStructure(
          patch, LOOP_MEMORY_LIMITS.dreamPatchMaxOperations)) ||
      (value.kind === "rollback" && value.dreams.length > 0)) {
    return null;
  }
  // v4.1.5: answered operator-assistance references are a required string
  // array. A rollback directive abandons the held round and carries none; the
  // redo must not inherit them.
  if (!Array.isArray(value.operatorAssistanceRequestIds) ||
      !value.operatorAssistanceRequestIds.every(
        (id) => typeof id === "string" && id.length > 0) ||
      (value.kind === "rollback" && value.operatorAssistanceRequestIds.length > 0)) {
    return null;
  }
  if (typeof value.branchId !== "string" || value.branchId.length === 0) return null;
  if (typeof value.transactionId !== "string" || value.transactionId.length === 0) {
    return null;
  }
  if (value.operatorAcceptance !== undefined &&
      !isOperatorAcceptance(value.operatorAcceptance)) return null;
  if (value.compiled !== undefined && !isCompiledRoundFacts(value.compiled)) {
    return null;
  }
  // v4.1.2: a committed/evaluated snapshot must satisfy the SAME no-baseline
  // evaluation contract the submission boundary enforced: required
  // memory_patch (empty is a no-op), conditional next_context, and the
  // existing outcome/blocker/refinement rules. A violation is not history;
  // the legacy reporter makes the loss visible.
  if (value.evaluation !== undefined) {
    if (!isRecord(value.evaluation)) return null;
    if (evaluationContractIssues(value.evaluation).length > 0) return null;
  }
  if (value.kind === "rollback") {
    if (!isRecoveryDirective(value.recovery)) return null;
    if (value.operatorAcceptance === undefined) return null;
    if (value.compiled !== undefined) return null;
  } else if (value.recovery !== undefined) {
    return null;
  }
  if (typeof value.roundId !== "string" || typeof value.loopId !== "string") {
    return null;
  }
  if (!Number.isInteger(value.round) || (value.round as number) < 1) return null;
  if (!Number.isInteger(value.attempt) || (value.attempt as number) < 1) return null;
  if (
    !["prepared", "prompted", "evaluated", "rejected", "committed", "terminated"]
      .includes(String(value.phase))
  ) return null;
  // Schema 6 structural invariant: a submitted evaluation always carries the
  // compile facts and the immutable operator surface. A round without them
  // cannot be re-derived from the same document, so it is not committed
  // history.
  if (value.kind === "evaluation" &&
      (value.phase === "evaluated" || value.phase === "committed")) {
    // Present fields have already passed the shape checks above.
    if (value.operatorAcceptance === undefined || value.compiled === undefined) return null;
  }
  const beforeEvidence = parseMachineObservations(value.beforeEvidence, resolver);
  if (!beforeEvidence) return null;
  const afterEvidence = value.afterEvidence === undefined
    ? undefined
    : parseMachineObservations(value.afterEvidence, resolver);
  if (value.afterEvidence !== undefined && !afterEvidence) return null;
  const snapshotRound = value.round as number;
  const snapshotRoundId = value.roundId as string;
  const snapshotTransactionId = value.transactionId as string;
  const snapshotBranchId = value.branchId as string;
  if (value.kind === "rollback") {
    // A rollback directive may carry the abandoned transaction's evidence,
    // but never that transaction's savepoints or restore marker. The
    // directive's `target` is the only checkpoint reference.
    if (value.beforeCheckpoint !== undefined ||
        value.beforeCheckpointError !== undefined ||
        value.checkpoints !== undefined ||
        value.restore !== undefined) return null;
  } else {
    if (value.beforeCheckpoint !== undefined) {
      if (!isCheckpointRef(value.beforeCheckpoint)) return null;
      const ref = value.beforeCheckpoint;
      if (ref.role !== "before" ||
          ref.round !== snapshotRound ||
          ref.roundId !== snapshotRoundId ||
          ref.transactionId !== snapshotTransactionId ||
          ref.branchId !== snapshotBranchId ||
          ref.redoRound !== snapshotRound) return null;
    }
    if (value.beforeCheckpointError !== undefined &&
        !isBeforeCheckpointError(value.beforeCheckpointError)) return null;
    if ((value.beforeCheckpoint === undefined) ===
        (value.beforeCheckpointError === undefined)) {
      const observedGitBefore = beforeEvidence.some(
        (observation) => observation.kind === "git" && observation.status === "observed",
      );
      // A Git-observed transaction owes a before-image or an explicit error.
      if (observedGitBefore) return null;
    }
    if (value.checkpoints !== undefined) {
      if (!Array.isArray(value.checkpoints) ||
          value.checkpoints.length > MAX_MID_CHECKPOINTS_PER_TRANSACTION) return null;
      const seen = new Set<string>();
      for (const item of value.checkpoints) {
        if (!isCheckpointRef(item)) return null;
        if (item.role !== "mid" ||
            item.round !== snapshotRound ||
            item.roundId !== snapshotRoundId ||
            item.transactionId !== snapshotTransactionId ||
            item.branchId !== snapshotBranchId ||
            item.redoRound !== snapshotRound) return null;
        if (seen.has(item.checkpointId)) return null;
        seen.add(item.checkpointId);
      }
    }
    if (value.restore !== undefined) {
      if (!isRestoreMarker(value.restore)) return null;
      if (value.restore.redoRound !== snapshotRound) return null;
      if (value.restore.directiveTransactionId !== snapshotBranchId) return null;
    }
  }
  if (value.result !== undefined && !isProcessResult(value.result)) return null;
  if (value.retryContext !== undefined) {
    if (!isRetryContext(value.retryContext)) return null;
    // Transient retry facts exist only between a rejection and the next
    // attempt. A committed/terminated document that carries them would leak
    // rejected-attempt evidence into history.
    if (value.phase !== "rejected" && value.phase !== "prompted") return null;
  }
  if (value.normalizationDiagnostics !== undefined) {
    if (!Array.isArray(value.normalizationDiagnostics) ||
        value.normalizationDiagnostics.length > 200) return null;
    for (const item of value.normalizationDiagnostics) {
      if (!isRecord(item) ||
          typeof item.path !== "string" ||
          typeof item.code !== "string" ||
          !["dropped", "truncated", "normalized", "rejected"]
            .includes(String(item.handling)) ||
          typeof item.detail !== "string") {
        return null;
      }
    }
  }
  if (value.submittedFields !== undefined) {
    if (!Array.isArray(value.submittedFields) ||
        value.submittedFields.length > 100 ||
        !value.submittedFields.every((item) => typeof item === "string") ||
        new Set(value.submittedFields).size !== value.submittedFields.length) {
      return null;
    }
  }
  // A normalized/committed evaluation always carries its attempted manifest.
  // A rollback directive is not an evaluation and has no manifest.
  if (value.kind === "evaluation" &&
      (value.phase === "evaluated" || value.phase === "committed") &&
      value.submittedFields === undefined) {
    return null;
  }
  if (value.promptArtifact !== undefined) {
    if (!isRecord(value.promptArtifact)) return null;
    const artifact = value.promptArtifact;
    // v3.9.1: schema 3 adds prompt-request render effects. An unsupported
    // artifact version is a HARD break: a round whose envelope does not parse
    // is not committed history, and `legacyTransactionRounds` reports the
    // loss explicitly instead of the loop looking complete while rounds are
    // missing.
    // v3.9.4: schema 4 requires the ID-level coverage proof. A missing or
    // malformed coverage object is a hard break, never an empty projection.
    const coverage = artifact.coverage;
    const coverageValid =
      isRecord(coverage) &&
      Array.isArray(coverage.active) &&
      coverage.active.every((entry) =>
        isRecord(entry) &&
        typeof entry.id === "string" &&
        typeof entry.kind === "string") &&
      Array.isArray(coverage.rendered) &&
      coverage.rendered.every((id) => typeof id === "string") &&
      Array.isArray(coverage.omitted) &&
      coverage.omitted.every((entry) =>
        isRecord(entry) &&
        typeof entry.id === "string" &&
        typeof entry.reason === "string") &&
      typeof coverage.complete === "boolean";
    // v4.0.2/v4.0.4: the context boundary is a REQUIRED artifact fact. An
    // artifact without a legal pair is a hard break, never an implicit
    // "fresh_invocation" default.
    // v4.0.5: the shared runtime whitelists are the only legality source; the
    // optional invocation instruction, when present, must be a non-empty
    // string. A malformed value is reported as legacy, never silently
    // accepted.
    const contextModeValid = isPromptContextMode(artifact.contextMode);
    const contextReasonValid = isPromptContextReason(artifact.contextReason);
    // The invocation duration fact is required and must name a
    // round on/before this one; a fresh invocation necessarily starts here.
    const invocationStartRound = artifact.invocationStartRound;
    const invocationStartValid =
      typeof invocationStartRound === "number" &&
      Number.isInteger(invocationStartRound) &&
      invocationStartRound >= 1 &&
      invocationStartRound <= snapshotRound &&
      (artifact.contextMode !== "fresh_invocation" ||
        invocationStartRound === snapshotRound);
    const instructionValid = artifact.currentUserInstruction === undefined ||
      (typeof artifact.currentUserInstruction === "string" &&
        artifact.currentUserInstruction.trim().length > 0);
    // v4.1.5: optional answered operator-assistance references are a string
    // array. A malformed value is a hard break, never silently accepted.
    const assistanceIdsValid = artifact.operatorAssistanceRequestIds === undefined ||
      (Array.isArray(artifact.operatorAssistanceRequestIds) &&
        artifact.operatorAssistanceRequestIds.every(
          (id) => typeof id === "string" && id.length > 0));
    if (
      artifact.schemaVersion !== PROMPT_ARTIFACT_SCHEMA_VERSION ||
      typeof artifact.roundId !== "string" ||
      // v4.0.3: the artifact identity is part of the transaction identity.
      artifact.roundId !== snapshotRoundId ||
      artifact.round !== snapshotRound ||
      artifact.attempt !== value.attempt ||
      typeof artifact.renderedPrompt !== "string" ||
      typeof artifact.promptHash !== "string" ||
      typeof artifact.stateHash !== "string" ||
      (artifact.stateFileDigest !== undefined &&
        (typeof artifact.stateFileDigest !== "string" ||
         !/^[0-9a-f]{64}$/.test(artifact.stateFileDigest))) ||
      !["l0", "l1", "l2"].includes(String(artifact.level)) ||
      !contextModeValid ||
      !contextReasonValid ||
      !instructionValid ||
      !invocationStartValid ||
      !assistanceIdsValid ||
      !coverageValid
    ) return null;
    // v4.0.4: the SAME legality guard the assembler enforces. An illegal
    // pair (for example a retry reason on attempt 1) is not committed history.
    if (promptContextPairIssue({
      level: artifact.level as "l0" | "l1" | "l2",
      mode: artifact.contextMode as PromptContextMode,
      reason: artifact.contextReason as PromptContextReason,
      attempt: artifact.attempt as number,
      round: artifact.round as number,
    }) !== null) return null;
  }

  const snapshot = {
    ...value,
    beforeEvidence,
    afterEvidence,
  } as unknown as RoundTransactionSnapshot;
  if (!validSources(snapshot) || snapshot.roundId !== makeRoundId(snapshot.loopId, snapshot.round)) {
    return null;
  }
  return snapshot;
}

export class RoundTransactionCoordinator {
  private readonly store: LoopStore;
  private readonly commitStore: RoundCommitStore;

  constructor(
    store: LoopStore,
    commitStore?: RoundCommitStore,
  ) {
    this.store = store;
    this.commitStore = commitStore ?? new VaultRoundCommitStore(this.store);
  }

  process(input: RoundTransactionInput): RoundTransactionOutcome {
    const { snapshot } = input;
    const finish = (outcome: RoundTransactionOutcome): RoundTransactionOutcome => {
      policyMetrics.recordRound(
        snapshot.loopId,
        outcome.result,
        outcome.replayed,
      );
      return outcome;
    };
    const expectedRoundId = makeRoundId(snapshot.loopId, snapshot.round);
    if (snapshot.roundId !== expectedRoundId) {
      throw new Error(
        `Round snapshot identity mismatch: ${snapshot.roundId} !== ${expectedRoundId}`,
      );
    }
    // Idempotency is decided from the held transaction identity before any
    // request payload is inspected. A retry after a client crash may carry a
    // malformed or incomplete payload; once the same transaction is already
    // committed, returning that durable result is the only safe outcome.
    // The transaction id check inside readCommitted still keeps a redo on the
    // same numeric round from replaying an abandoned branch.
    const committed = this.readCommitted(snapshot);
    if (committed) {
      logEvent("round_transaction_replay", {
        loopId: snapshot.loopId,
        round: snapshot.round,
        roundId: snapshot.roundId,
      });
      return finish(committed);
    }
    // v4.1.2: direct/library callers bypass the MCP boundary. Enforce the
    // same evaluation contract here, then validate the patch against the
    // committed branch it will be folded into. A non-composing patch must
    // never reach the Vault: the next read would throw loop_memory_invalid.
    const contractIssues = evaluationContractIssues(input.selfEval);
    if (contractIssues.length > 0) {
      throw new EvaluationContractError(contractIssues);
    }
    // Direct/library callers bypass the MCP boundary. A success
    // declaration with a remaining criterion claim can never be committed.
    const remainingUnderSuccess = successClaimConflict(input.selfEval);
    if (remainingUnderSuccess.length > 0) {
      throw new EvaluationContractError([{
        path: "claims",
        code: "success_with_remaining_claim",
        detail:
          "outcome=success cannot carry a remaining criterion claim: " +
          remainingUnderSuccess.join(", "),
      }]);
    }
    const memoryHistory = input.history ??
      loadCommittedHistory(this.store, snapshot.loopId);
    // v4.1.4 (P2): the evaluation patch is validated against the committed
    // fold PLUS the held round's dreams, in order. The submission boundary
    // uses the same base; a divergence here would throw an ordinary Error
    // after evidence collection instead of a clean `evaluation_invalid`.
    const memoryIssues = validateLoopMemoryPatch(
      input.selfEval.memory_patch,
      evaluationMemoryBase(memoryHistory, snapshot.round, snapshot.dreams),
      { allowRemove: true },
    ).issues;
    if (memoryIssues.length > 0) {
      throw new Error(
        "Refusing a round with a non-composing memory_patch: " +
        memoryIssues.map((issue) => `${issue.path} ${issue.code}`).join("; "),
      );
    }

    const attempt = snapshot.phase === "rejected"
      ? snapshot.attempt + 1
      : snapshot.attempt;
    // v3.8: the round delta is DERIVED, never persisted — the transaction
    // stores the two factual observation collections and this pure function
    // is the single derivation every reader shares.
    const roundDeltas = deriveRoundObservationDelta(
      snapshot.beforeEvidence,
      input.actualEvidence,
    );
    const coordinator = new RoundCoordinator(this.store);
    const result = coordinator.processRound({
      loopId: snapshot.loopId,
      currentRound: snapshot.round,
      maxRounds: input.maxRounds,
      ...(input.history ? { history: input.history } : {}),
      selfEval: input.selfEval,
      attempt,
      evidenceDeltas: roundDeltas,
      beforeEvidence: snapshot.beforeEvidence,
      ...(snapshot.restore ? { restore: snapshot.restore } : {}),
      entrypointTrust: input.entrypointTrust,
      afterEvidence: input.actualEvidence,
    });

    const evaluated: RoundTransactionSnapshot = {
      ...snapshot,
      attempt,
      phase: "evaluated",
      afterEvidence: input.actualEvidence,
      evaluation: input.selfEval,
      result,
      ...(input.normalizationDiagnostics !== undefined
        ? { normalizationDiagnostics: input.normalizationDiagnostics }
        : {}),
      // Every evaluated/committed snapshot carries the attempted manifest.
      // The MCP boundary always supplies it; direct library callers that do
      // not are recorded with an empty manifest rather than an unsupported
      // missing key.
      submittedFields: input.submittedFields ?? [],
      updatedAt: Date.now(),
    };

    if (result.action === "reject") {
      return finish({
        snapshot: { ...evaluated, phase: "rejected", updatedAt: Date.now() },
        result,
        replayed: false,
      });
    }

    const committedSnapshot: RoundTransactionSnapshot = {
      ...evaluated,
      phase: "committed",
      // v4.0.3: transient retry facts die at the commit boundary. The retry
      // prompt artifact remains the record of what the Agent was asked.
      retryContext: undefined,
      updatedAt: Date.now(),
    };
    if (!snapshot.compiled || !snapshot.operatorAcceptance) {
      throw new Error(
        "An evaluation commit requires compile facts and the operator acceptance snapshot",
      );
    }
    const metadata = {
      schema_version: ROUND_TRANSACTION_SCHEMA_VERSION,
      round_id: snapshot.roundId,
      snapshot: committedSnapshot,
      result,
    };

    try {
      this.commitStore.appendFeedback(
        snapshot.loopId, snapshot.round, metadata, input.lease);
    } catch (error) {
      if (!(error instanceof SessionLeaseConflictError) &&
          (error as { code?: unknown }).code !== "lease_conflict") {
        policyMetrics.recordVaultWriteError("feedback_persist");
        logEvent("vault_write_error", { error: "feedback_persist" });
      }
      throw error;
    }
    // v3.7.1: a recovery decision commits as the CURRENT round, which the
    // incremental hydration cache never re-reads before the restore compile
    // (it targets the same round). Drop the cache so the rollback — and its
    // Recovery Brief facts — is visible to the very next compile.
    logEvent("round_complete", {
      loopId: snapshot.loopId,
      round: snapshot.round,
      agentOutcome: result.agentOutcome,
    });

    const persisted = this.readCommitted(committedSnapshot);
    if (!persisted) {
      throw new Error(`Round transaction commit failed: ${snapshot.roundId}`);
    }
    logEvent("round_transaction_commit", {
      loopId: snapshot.loopId,
      round: snapshot.round,
      roundId: snapshot.roundId,
      action: result.action,
    });
    return finish({ snapshot: committedSnapshot, result, replayed: false });
  }

  /** v3.9.6: commit an Agent-initiated rollback directive. This path does not
   *  run verification or enforcement: abandoning work is an action, not a
   *  success claim. The directive is a typed event, not a `:feedback` round. */
  commitRecovery(input: RecoveryTransactionInput): RoundTransactionOutcome {
    const { snapshot, recovery } = input;
    if (snapshot.kind !== "evaluation") {
      throw new Error(`Cannot recover from a ${snapshot.kind} transaction`);
    }
    const existing = this.readRecoveryCommitted(
      input.loopId,
      snapshot.round,
      recovery.transaction_id,
    );
    if (existing) {
      policyMetrics.recordRound(input.loopId, existing.result, true);
      return existing;
    }

    // v4.1.2: a recovery patch is required, upsert-only, and must compose
    // with the base visible at its fork point. Direct/library callers bypass
    // the MCP boundary; the Vault must never receive a directive that the
    // next fold would reject.
    if (!isLoopMemoryPatchStructure(recovery.memory_patch)) {
      throw new Error(
        "Refusing a rollback directive with a malformed memory_patch: " +
        "the patch does not satisfy the structural limits",
      );
    }
    const recoveryMemoryIssues = validateLoopMemoryPatch(
      recovery.memory_patch,
      deriveLoopMemory(
        input.history ?? loadCommittedHistory(this.store, input.loopId),
        recovery.target.redo_round,
      ),
      { allowRemove: false },
    ).issues;
    if (recoveryMemoryIssues.length > 0) {
      throw new Error(
        "Refusing a rollback directive with a non-composing memory_patch: " +
        recoveryMemoryIssues
          .map((issue) => `${issue.path} ${issue.code}`)
          .join("; "),
      );
    }

    const committedSnapshot: RoundTransactionSnapshot = {
      ...snapshot,
      kind: "rollback",
      sources: { ...snapshot.sources, dreamBasis: [] },
      transactionId: recovery.transaction_id,
      phase: "committed",
      afterEvidence: input.actualEvidence,
      // A recovery directive has no evaluation; it is an action, never a
      // success claim.
      evaluation: undefined,
      result: undefined,
      // The operator surface is immutable and survives the rollback. The
      // directive carries the same byte-identical copy as the abandoned
      // evaluation so a cold process can still recover it.
      ...(snapshot.operatorAcceptance
        ? { operatorAcceptance: snapshot.operatorAcceptance }
        : {}),
      compiled: undefined,
      // The abandoned transaction's savepoints/restore marker belong to that
      // attempt, not to the child branch. The directive target is the only
      // recovery point recorded by this event.
      beforeCheckpoint: undefined,
      beforeCheckpointError: undefined,
      checkpoints: undefined,
      restore: undefined,
      retryContext: undefined,
      // v4.1.4 (P3): the directive abandons the held round, so its dreams are
      // discarded HERE, explicitly. It is constructed with `...snapshot`, and
      // the parser rejects a rollback document that carries any.
      dreams: [],
      // v4.1.5: the redo does not inherit the abandoned round's operator
      // exchanges either. The records remain in the Vault for audit.
      operatorAssistanceRequestIds: [],
      recovery,
      submittedFields: [],
      normalizationDiagnostics: [],
      updatedAt: Date.now(),
    };
    const result: RoundProcessResult = {
      action: "recovery",
      reason: recovery.reason,
      recovery,
      agentOutcome: null,
      evidencePosture: rollbackEvidencePosture(snapshot.round),
    };
    if (!committedSnapshot.operatorAcceptance) {
      throw new Error(
        "A rollback directive requires the immutable operator acceptance snapshot",
      );
    }
    const envelope = {
      schema_version: ROUND_TRANSACTION_SCHEMA_VERSION,
      round_id: snapshot.roundId,
      snapshot: committedSnapshot,
      result,
    };
    try {
      this.commitStore.appendRollbackDirective(
        input.loopId,
        snapshot.round,
        recovery.transaction_id,
        envelope,
        input.lease,
      );
    } catch (error) {
      if (!(error instanceof SessionLeaseConflictError) &&
          (error as { code?: unknown }).code !== "lease_conflict") {
        policyMetrics.recordVaultWriteError("rollback_persist");
        logEvent("vault_write_error", { error: "rollback_persist" });
      }
      throw error;
    }
    const persisted = this.readRecoveryCommitted(
      input.loopId,
      snapshot.round,
      recovery.transaction_id,
    );
    if (!persisted) {
      throw new Error(`Rollback directive read-back failed: ${recovery.transaction_id}`);
    }
    policyMetrics.recordRound(input.loopId, result, false);
    logEvent("rollback_directive_committed", {
      loopId: input.loopId,
      round: snapshot.round,
      transactionId: recovery.transaction_id,
      target: recovery.target,
    });
    return { snapshot: committedSnapshot, result, replayed: false };
  }

  private readRecoveryCommitted(
    loopId: string,
    round: number,
    transactionId: string,
  ): RoundTransactionOutcome | null {
    const entry = this.commitStore.findRollback(loopId, round, transactionId);
    if (!entry) return null;
    const lineage = isRecord(entry.loop_lineage) ? entry.loop_lineage : null;
    const transaction = lineage && isRecord(lineage.round_transaction)
      ? lineage.round_transaction
      : null;
    if (!transaction) return null;
    const snapshot = parseRoundTransactionSnapshot(
      transaction.snapshot,
      storeBoundaryResolver(this.store, loopId),
    );
    const result = transaction.result;
    if (!snapshot || snapshot.kind !== "rollback" || !isProcessResult(result)) {
      return null;
    }
    if (transactionIdentityIssue(entry, {
      loopId,
      round,
      schemaVersion: ROUND_TRANSACTION_SCHEMA_VERSION,
      transactionId,
    })) return null;
    // v4.1.7: a committed entry is frozen and shared by the decode memory.
    // A snapshot that re-enters mutable session state is a copy, never an
    // alias of the frozen committed document.
    return {
      snapshot: structuredClone(snapshot),
      result: structuredClone(result),
      replayed: true,
    };
  }

  /** Recover an already committed decision without evaluating or writing. */
  recover(snapshot: RoundTransactionSnapshot): RoundTransactionOutcome | null {
    const outcome = snapshot.kind === "rollback"
      ? this.readRecoveryCommitted(snapshot.loopId, snapshot.round, snapshot.transactionId)
      : this.readCommitted(snapshot);
    if (outcome) {
      policyMetrics.recordRound(snapshot.loopId, outcome.result, true);
    }
    return outcome;
  }

  private readCommitted(
    expected: RoundTransactionSnapshot,
  ): RoundTransactionOutcome | null {
    const taskId = `loop:${expected.loopId}:r${expected.round}:feedback`;
    const entries = this.commitStore.find(expected.loopId, expected.round);
    for (const entry of entries) {
      if (entry.task_id !== taskId) continue;
      const outcome = this.outcomeFromEntry(entry, expected);
      if (outcome) return outcome;
    }
    return null;
  }

  private outcomeFromEntry(
    entry: VaultEntry,
    expected: RoundTransactionSnapshot,
  ): RoundTransactionOutcome | null {
    const lineage = isRecord(entry.loop_lineage) ? entry.loop_lineage : null;
    const transaction = lineage && isRecord(lineage.round_transaction)
      ? lineage.round_transaction
      : null;
    if (!transaction || transaction.round_id !== expected.roundId) return null;
    if (transactionIdentityIssue(entry, {
      loopId: expected.loopId,
      round: expected.round,
      schemaVersion: ROUND_TRANSACTION_SCHEMA_VERSION,
      transactionId: expected.transactionId,
    })) return null;
    const snapshot = parseRoundTransactionSnapshot(
      transaction.snapshot,
      storeBoundaryResolver(this.store, expected.loopId),
    );
    const result = transaction.result;
    if (!snapshot || !isProcessResult(result)) return null;
    // v3.9.7: the numeric round identity is NOT enough. A deep restore reuses
    // `target.redo_round`, where the abandoned branch already committed a
    // feedback round with the same roundId. Replaying it would silently discard
    // the redo submission. The transaction id is the branch-scoped identity.
    if (snapshot.transactionId !== expected.transactionId) return null;
    // v4.1.7: see readRecoveryCommitted — never hand a frozen committed
    // object to mutable session state by reference.
    return {
      snapshot: structuredClone(snapshot),
      result: structuredClone(result),
      replayed: true,
    };
  }
}
