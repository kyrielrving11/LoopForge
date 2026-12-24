/** Canonical read model for committed rounds.
 *
 * Durable documents remain the source of truth. This module is the only
 * place that interprets their transaction envelope or the compiler's merged
 * lineage representation. Consumers receive one stable, read-only view.
 */

import { validSources } from "./round-sources.js";
import type { MachineObservation } from "./protocol.js";
import type { ObservationDelta } from "./evidence-provider.js";
import { observationVersionIssue } from "./evidence-provider.js";
import { promptContextPairIssue } from "./context-boundary.js";
import type { PromptContextPairInput } from "./context-boundary.js";
import {
  PROMPT_ARTIFACT_SCHEMA_VERSION,
  isPromptContextMode,
  isPromptContextReason,
  makeLoopRoundResult,
} from "./protocol.js";
import type { VaultEntry } from "./loop-store.js";
import type {
  CheckpointRef,
  CompiledRoundFacts,
  CriterionClaim,
  EvidencePosture,
  LoopMemoryPatch,
  LoopRoundResult,
  OperatorAcceptance,
  PromptArtifact,
  RecoveryDirective,
  RoundOutcome,
  SelfEvaluation,
  SubmissionDiagnostic,
} from "./protocol.js";
import type { RoundProcessResult } from "./round-coordinator.js";
import {
  ROUND_TRANSACTION_SCHEMA_VERSION,
  deriveRoundObservationDelta,
  isProcessResult,
  isRecoveryDirective,
  parseRoundTransactionSnapshot,
  rootBranchId,
  transactionSchemaVersionOf,
} from "./round-transaction.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import { effectiveOutcome, evaluationContractIssues } from "./self-eval.js";
import {
  isLoopMemoryPatchStructure,
  LOOP_MEMORY_LIMITS,
} from "./loop-memory.js";
import { entryRound, isRecord } from "./token-utils.js";
import { transactionIdentityIssue } from "./transaction-identity.js";
import type { BoundaryResolver } from "./workspace-boundary.js";

export type CommittedAction = "continue" | "stop" | "recovery";

export interface CommittedRoundView {
  readonly sources?: import("./protocol.js").RoundSources;
  readonly source: "feedback" | "rollback";
  readonly sourceEntry: VaultEntry | Record<string, unknown>;
  readonly loopId: string;
  readonly round: number;
  readonly roundId: string;
  /** v3.9.6: transaction/branch identity. Optional on hand-built/library
   *  views; committed decoders always set them. The branch read model
   *  normalizes a missing kind/branch to an evaluation on the root branch. */
  readonly transactionId?: string;
  readonly branchId?: string;
  readonly kind?: "evaluation" | "rollback";
  /** v3.9.6: rollback directive facts; null for ordinary evaluation rounds. */
  readonly recovery?: RecoveryDirective | null;
  /** v3.9.7: the transaction's automatic before-image, if one was captured. */
  readonly beforeCheckpoint: CheckpointRef | null;
  /** v3.9.7: Agent-created mid-round savepoints on this transaction. */
  readonly checkpoints: CheckpointRef[];
  /** v3.9.7: present only on a redo transaction that completed a verified
   *  restore. The directive remains the target's one source. */
  readonly restore: RoundTransactionSnapshot["restore"] | null;
  /** Operator-owned immutable acceptance, when this transaction carries it. */
  readonly operatorAcceptance: OperatorAcceptance | null;
  /** v4.0.1: the compile facts stamped at commit, when present. */
  readonly compiled: CompiledRoundFacts | null;
  readonly attempt: number;
  readonly promptArtifact: PromptArtifact | null;
  readonly evaluation: SelfEvaluation | null;
  /** v4.1.4: the Agent's committed advisory criterion claims. */
  readonly claims: CriterionClaim[] | null;
  /** v4.1.4: the dreams committed with this round, in submission order. A
   *  rollback directive carries none. They fold at `(round, 1, k)`, before
   *  the evaluation patch at `(round, 2)`. */
  readonly dreams: LoopMemoryPatch[];
  readonly result: RoundProcessResult | null;
  /** v4.0.3: the evidence posture persisted with this transaction. The
   *  current (schema 8) decoder refuses a commit without one, so this is null
   *  only on a hand-built/library view. */
  readonly evidencePosture: EvidencePosture | null;
  readonly action: CommittedAction;
  /** v4.0.6: the Agent-declared outcome. */
  readonly agentOutcome: RoundOutcome | null;
  /** v4.0.6: the Agent's committed overall-objective refinement, if this
   *  round carried one. The latest such value on the current branch is the
   *  working objective text. */
  readonly objectiveRefinement?: string;
  readonly beforeEvidence: MachineObservation[];
  readonly afterEvidence: MachineObservation[];
  /** v3.8: derived before→after delta — never persisted (the transaction
   *  stores only the two factual collections). */
  readonly observationDelta: ObservationDelta[];
  /** v3.9.1: persisted normalization metadata. */
  readonly normalizationDiagnostics: SubmissionDiagnostic[];
  readonly submittedFields: string[];
  /** v3.8: true when the round committed without after-phase observations —
   *  its machine evidence is incomplete and must never be substituted with
   *  the before baseline. */
  readonly evidenceIncomplete: boolean;
  /** Normalized round-level declarations used by compiler projections. */
  readonly outputSummary?: string;
  readonly discoveredConstraints?: string[];
  readonly activeConstraints?: string[];
  /** Effective retirements from the compile that produced this round. */
  readonly compiledRetirements?: string[];
  readonly retractedConstraints?: string[];
}

function committedAction(value: unknown): CommittedAction | null {
  return value === "continue" || value === "stop" || value === "recovery"
    ? value
    : null;
}

function snapshots(value: unknown): MachineObservation[] {
  return Array.isArray(value) ? value as MachineObservation[] : [];
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** Decode a durable :feedback entry. Reject/terminate/in-flight envelopes are
 * not committed history and therefore do not produce a view. */
/** v3.9.1: a round is evidence-incomplete when it has no after evidence at
 *  all, or when Git was configured/appeared but either boundary is not
 *  observable. A command-only round is not incomplete merely because it has
 *  no Git observation. */
function evidenceIncomplete(
  after: ReadonlyArray<MachineObservation>,
  deltas: ReadonlyArray<ObservationDelta>,
): boolean {
  if (after.length === 0) return true;
  // No Git delta means Git was not part of this round. A Git delta whose
  // change set is null means the boundary pair could not be compared —
  // including a missing before baseline.
  return deltas.some((delta) =>
    delta.kind === "git" && delta.changedFiles === null);
}

// Shared accessors keep the same object layout across long histories. The
// delta stays lazy and belongs to the lifetime of this one decoded view.
const observedDeltas = new WeakMap<CommittedRoundView, ObservationDelta[]>();
const evidenceAccessors: PropertyDescriptorMap = {
  observationDelta: {
    enumerable: true,
    get(this: CommittedRoundView): ObservationDelta[] {
      let delta = observedDeltas.get(this);
      if (!delta) {
        delta = deriveRoundObservationDelta(this.beforeEvidence, this.afterEvidence);
        if (Object.isFrozen(this)) {
          for (const row of delta) {
            if (row.changedFiles) Object.freeze(row.changedFiles);
            if (row.progress) Object.freeze(row.progress);
            Object.freeze(row);
          }
          Object.freeze(delta);
        }
        observedDeltas.set(this, delta);
      }
      return delta;
    },
  },
  evidenceIncomplete: {
    enumerable: true,
    get(this: CommittedRoundView): boolean {
      return evidenceIncomplete(this.afterEvidence, this.observationDelta);
    },
  },
};

/** v3.9.1: ONE view builder over ONE transaction snapshot. Both the durable
 *  feedback entry and the engine's hydrated merged entry call it, so there is
 *  no second evaluation/history interpretation. */
function viewFromSnapshot(input: {
  source: "feedback" | "rollback";
  sourceEntry: VaultEntry | Record<string, unknown>;
  snapshot: RoundTransactionSnapshot;
  result: RoundProcessResult;
}): CommittedRoundView | null {
  const { snapshot, result } = input;
  if (snapshot.phase !== "committed") return null;
  const action = committedAction(result.action);
  if (!action) return null;
  const round = snapshot.round;
  const loopId = snapshot.loopId;
  if (round < 1 || !loopId) return null;
  const evaluation = snapshot.evaluation ?? null;
  const outcome = evaluation ? effectiveOutcome(evaluation) : null;
  const beforeEvidence = snapshots(snapshot.beforeEvidence);
  const afterEvidence = snapshots(snapshot.afterEvidence);
  const view = {
    source: input.source,
    sourceEntry: input.sourceEntry,
    loopId,
    round,
    roundId: snapshot.roundId,
    sources: snapshot.sources,
    transactionId: snapshot.transactionId,
    branchId: snapshot.branchId,
    kind: snapshot.kind,
    recovery: snapshot.recovery ?? null,
    beforeCheckpoint: snapshot.beforeCheckpoint ?? null,
    checkpoints: snapshot.checkpoints ?? [],
    restore: snapshot.restore ?? null,
    operatorAcceptance: snapshot.operatorAcceptance ?? null,
    compiled: snapshot.compiled ?? null,
    attempt: snapshot.attempt,
    promptArtifact: snapshot.promptArtifact ?? null,
    evaluation,
    claims: evaluation?.claims ?? null,
    // v4.1.4 (P4): this object is built from an explicit field list and cast,
    // so a missing `dreams` would NOT be a type error — and committed dreams
    // would silently disappear from every later fold.
    dreams: snapshot.dreams,
    result,
    evidencePosture: result.evidencePosture ?? null,
    action,
    agentOutcome: result.agentOutcome ?? outcome,
    ...(evaluation && typeof evaluation.objective_refinement === "string" &&
        evaluation.objective_refinement.trim().length > 0
      ? { objectiveRefinement: evaluation.objective_refinement }
      : {}),
    beforeEvidence,
    afterEvidence,
    normalizationDiagnostics: snapshot.normalizationDiagnostics ?? [],
    submittedFields: snapshot.submittedFields ?? [],
    outputSummary: evaluation?.output_summary,
    discoveredConstraints: strings(evaluation?.discovered_constraints),
    activeConstraints: snapshot.compiled
      ? [...snapshot.compiled.constraintsActive]
      : [],
    compiledRetirements: snapshot.compiled
      ? [...snapshot.compiled.constraintsRetired]
      : [],
    retractedConstraints: strings(evaluation?.retracted_constraints),
  };
  Object.defineProperties(view, evidenceAccessors);
  return view as unknown as CommittedRoundView;
}

export function decodeCommittedRound(
  entry: VaultEntry,
  resolver?: BoundaryResolver,
): CommittedRoundView | null {
  if (!String(entry.task_id ?? "").endsWith(":feedback")) return null;
  const lineage = isRecord(entry.loop_lineage) ? entry.loop_lineage : null;
  const transaction = lineage && isRecord(lineage.round_transaction)
    ? lineage.round_transaction
    : null;
  if (!transaction) return null;
  // v3.8: the transaction schema is a HARD break — an envelope that does not
  // parse (legacy version, malformed observations) is not committed history.
  // legacyTransactionRounds() reports the loss explicitly; it is never
  // silently decoded into a partial view.
  const snapshot = parseRoundTransactionSnapshot(transaction.snapshot, resolver);
  if (!snapshot || snapshot.kind !== "evaluation") return null;
  const identityIssue = transactionIdentityIssue(entry);
  if (identityIssue) return null;
  const resultValue = isRecord(transaction.result)
    ? transaction.result
    : snapshot.result;
  // v4.0.3/v4.0.6: a current-schema (9) committed result must carry a
  // well-formed Evidence Posture and a well-formed Agent outcome. A missing or
  // corrupt posture/result is a HARD break, never re-derived at read time.
  if (!isRecord(resultValue) || !isProcessResult(resultValue)) return null;
  return viewFromSnapshot({
    source: "feedback",
    sourceEntry: entry,
    snapshot,
    result: resultValue as unknown as RoundProcessResult,
  });
}

/** v3.9.6: decode a committed rollback directive event. It is a typed event
 *  in the round document, never a normal feedback round. */
export function decodeRollbackEvent(
  entry: VaultEntry,
  resolver?: BoundaryResolver,
): CommittedRoundView | null {
  if (entry.task_type !== "rollback_directive") return null;
  const lineage = isRecord(entry.loop_lineage) ? entry.loop_lineage : null;
  const transaction = lineage && isRecord(lineage.round_transaction)
    ? lineage.round_transaction
    : null;
  if (!transaction) return null;
  const snapshot = parseRoundTransactionSnapshot(transaction.snapshot, resolver);
  if (!snapshot || snapshot.kind !== "rollback" || !snapshot.recovery) return null;
  const identityIssue = transactionIdentityIssue(entry);
  if (identityIssue) return null;
  const resultValue = isRecord(transaction.result)
    ? transaction.result
    : snapshot.result;
  if (!isRecord(resultValue) || !isProcessResult(resultValue)) return null;
  const result = resultValue as unknown as RoundProcessResult;
  if (result.action !== "recovery") return null;
  return viewFromSnapshot({
    source: "rollback",
    sourceEntry: entry,
    snapshot,
    result,
  });
}

/** Normalize committed history: rollback directives disappear, later records
 * replace earlier records for the same logical round, and output is ascending. */
/** v4.0.1: decode either an ordinary committed round or a rollback event.
 *  There is no merged-lineage representation any more: a committed round is
 *  exactly its durable :feedback envelope, and a rollback is its event. */
export function decodeCommittedRecord(
  entry: unknown,
  resolver?: BoundaryResolver,
): CommittedRoundView | null {
  return decodeCommittedRound(entry as VaultEntry, resolver) ??
    decodeRollbackEvent(entry as VaultEntry, resolver);
}

/** THE committed-view → compiler-request projection.
 *
 *  The compiler once received these fields from the caller's mutable
 *  `last_round_result`, which existed on the live path and was absent on
 *  resume/unpause/recovery compiles. This projection lets one committed
 *  fact source feed every consumer. Optional declarations are read from the
 *  decoded view where it exposes them. */
export function roundResultFromCommittedRound(
  view: CommittedRoundView,
): LoopRoundResult {
  const evaluation = view.evaluation;
  return makeLoopRoundResult({
    round: view.round,
    output_summary: evaluation?.output_summary ?? "",
    discovered_constraints: [...(view.discoveredConstraints ?? [])],
    claims: view.claims ?? undefined,
    retracted_constraints: [...(view.retractedConstraints ?? [])],
    worker_results: [...(evaluation?.worker_results ?? [])],
    agentOutcome: evaluation
      ? effectiveOutcome(evaluation)
      : view.agentOutcome ?? undefined,
    blocker: evaluation?.blocker,
  });
}

/** The ONE pending-directive lookup for a redo round. The directive's
 *  `target.redo_round` is the branch fence, so a deep restore and a
 *  same-round redo match the same way. */
export function pendingRecoveryRecord(
  entries: ReadonlyArray<unknown>,
  redoRound: number,
): CommittedRoundView | null {
  return pendingRollbackDirective(entries, redoRound);
}

/** Lineage sub-object of an entry (`loop_lineage`; v3.7: the legacy
 *  top-level `lineage` alias was removed), or {} when absent. */
export function entryLineage(entry: unknown): Record<string, unknown> {
  if (!isRecord(entry)) return {};
  const value = entry.loop_lineage;
  return isRecord(value) ? value : {};
}

/** v3.9.6: the ONE branch read model. */
export interface BranchView {
  loopId: string;
  branchId: string;
  /** Evaluation rounds on the current branch, ascending. */
  rounds: CommittedRoundView[];
  /** Rollback directives on the chain, chronological. */
  directives: CommittedRoundView[];
  /** The last directive whose child branch has no evaluation commit yet. */
  pendingDirective: CommittedRoundView | null;
}

/** Resolve the current branch from already-decoded committed views. This is
 *  the branch walker itself; `resolveBranch` is only the entry-decoding
 *  wrapper, so a caller that already holds the views (the history loader)
 *  never decodes the same entries twice.
 *
 *  v4.1.7: evaluations and rollbacks are grouped by exact branch id ONCE, so
 *  each chain step is a lookup instead of a full scan. Ordering, truncation,
 *  duplicate-round resolution and the cycle guard are unchanged. */
export function resolveBranchViews(
  records: ReadonlyArray<CommittedRoundView>,
): BranchView {
  const kindOf = (view: CommittedRoundView): "evaluation" | "rollback" =>
    view.kind ?? "evaluation";
  const first = records.find((view) => kindOf(view) === "evaluation") ?? records[0];
  if (!first) {
    return { loopId: "", branchId: "", rounds: [], directives: [], pendingDirective: null };
  }
  const loopId = first.loopId;
  const branchOf = (view: CommittedRoundView): string =>
    view.branchId ?? rootBranchId(loopId);
  const evaluationsByBranch = new Map<string, CommittedRoundView[]>();
  const rollbacksByBranch = new Map<string, CommittedRoundView[]>();
  for (const view of records) {
    const branch = branchOf(view);
    if (kindOf(view) === "evaluation") {
      let list = evaluationsByBranch.get(branch);
      if (!list) {
        list = [];
        evaluationsByBranch.set(branch, list);
      }
      list.push(view);
    } else if (view.recovery !== null && view.recovery !== undefined) {
      let list = rollbacksByBranch.get(branch);
      if (!list) {
        list = [];
        rollbacksByBranch.set(branch, list);
      }
      list.push(view);
    }
  }
  for (const list of evaluationsByBranch.values()) {
    list.sort((a, b) => a.round - b.round);
  }
  for (const list of rollbacksByBranch.values()) {
    list.sort((a, b) => a.round - b.round ||
      (a.transactionId ?? "").localeCompare(b.transactionId ?? ""));
  }

  let branchId = rootBranchId(loopId);
  let rounds = [...(evaluationsByBranch.get(branchId) ?? [])];
  const directives: CommittedRoundView[] = [];
  const seen = new Set<string>();

  for (;;) {
    const candidates = rollbacksByBranch.get(branchId) ?? [];
    if (candidates.length === 0) break;
    // A branch closes exactly once. If corrupt data has more, the latest one
    // is the effective directive; the others remain visible in the raw log.
    const directive = candidates[candidates.length - 1]!;
    const directiveId = directive.transactionId ?? directive.roundId;
    if (seen.has(directiveId)) break;
    seen.add(directiveId);
    const recovery = directive.recovery!;
    // v3.9.7: the fence is the explicit redo round, not a nominal target
    // round. A before/mid checkpoint's redo round is its owning round.
    rounds = rounds.filter((view) => view.round < recovery.target.redo_round);
    const child = recovery.transaction_id;
    rounds = [...rounds, ...(evaluationsByBranch.get(child) ?? [])];
    directives.push(directive);
    branchId = child;
  }

  const byRound = new Map<number, CommittedRoundView>();
  for (const view of rounds) byRound.set(view.round, view);
  rounds = [...byRound.values()].sort((a, b) => a.round - b.round);

  let pendingDirective: CommittedRoundView | null = null;
  const latest = directives[directives.length - 1];
  if (latest && latest.recovery) {
    const child = latest.recovery.transaction_id;
    const hasChildRound = (evaluationsByBranch.get(child) ?? []).length > 0;
    if (!hasChildRound) pendingDirective = latest;
  }

  return { loopId, branchId, rounds, directives, pendingDirective };
}

/** Resolve the current branch from committed records in the raw entry view.
 *  Decoding happens once here; the walker itself is `resolveBranchViews`. */
export function resolveBranch(
  entries: ReadonlyArray<unknown>,
  resolver?: BoundaryResolver,
): BranchView {
  return resolveBranchViews(
    entries
      .map((entry) => decodeCommittedRecord(entry, resolver))
      .filter((view): view is CommittedRoundView => view !== null),
  );
}

/** v3.9.6: current-branch evaluation rounds. */
export function branchRounds(
  entries: ReadonlyArray<unknown>,
  resolver?: BoundaryResolver,
): CommittedRoundView[] {
  return resolveBranch(entries, resolver).rounds;
}

/** v3.9.6: rollback directive chain. */
export function branchDirectives(
  entries: ReadonlyArray<unknown>,
  resolver?: BoundaryResolver,
): CommittedRoundView[] {
  return resolveBranch(entries, resolver).directives;
}

/** v3.9.6: the pending directive controlling a redo round. */
export function pendingRollbackDirective(
  entries: ReadonlyArray<unknown>,
  redoRound?: number,
  resolver?: BoundaryResolver,
): CommittedRoundView | null {
  const pending = resolveBranch(entries, resolver).pendingDirective;
  if (!pending?.recovery) return null;
  if (redoRound !== undefined && pending.recovery.target.redo_round !== redoRound) {
    return null;
  }
  return pending;
}

/** v3.9.6: live history window = current branch below the round being
 *  compiled. `currentRound` is the round being prepared/submitted. */
export function derivationRounds(
  entries: ReadonlyArray<unknown>,
  currentRound: number = Number.POSITIVE_INFINITY,
): CommittedRoundView[] {
  return branchRounds(entries).filter((view) => view.round < currentRound);
}

/** v3.9.6: read-only history = current branch rounds. No session frontier,
 *  no numeric fence, no second cursor. */
export function readOnlyRounds(
  entries: ReadonlyArray<unknown>,
): CommittedRoundView[] {
  return branchRounds(entries);
}

/** v3.9.6: read-only rollback events = committed directive chain. */
export function readOnlyRollbacks(
  entries: ReadonlyArray<unknown>,
): CommittedRoundView[] {
  return branchDirectives(entries);
}

/** v3.8: Rounds whose persisted transaction carries a LEGACY schema version.
 *  A hard version break must be visible, not silent: these rounds drop out of
 *  history views, so audit/status surface them here instead of letting the
 *  loop look complete while rounds are missing. */
export interface LegacyRound {
  round: number;
  schemaVersion: number;
  /** v3.8.1: which versioned envelope rejected the round. All are hard
   *  breaks — a round that fails any check is not committed history — so all
   *  must be REPORTED, not just the transaction one.
   *  v3.9.1 adds "observation": a transaction whose embedded Git/command
   *  observation schema is unsupported. v4.0.4 adds "prompt_context": the
   *  artifact has the current schema but an illegal context-boundary pair.
   *  v4.1.2 adds "evaluation" / "recovery": a current-version snapshot whose
   *  evaluation contract or rollback directive shape is invalid.
   *  v4.1.4 adds "dreams": the held round's dream array is missing, malformed
   *  or over its caps, or a rollback directive carries dreams. */
  envelope:
    | "transaction"
    | "prompt_artifact"
    | "prompt_context"
    | "observation"
    | "evaluation"
    | "recovery"
    | "sources"
    | "dreams";
}

/** One entry's legacy verdict, or null when it is not a legacy round.
 *  `legacyTransactionRounds` is the list form; the history decoder memoizes
 *  this per verified entry by object identity. */
export function legacyTransactionRound(entry: unknown): LegacyRound | null {
  if (!isRecord(entry)) return null;
  const lineage = entryLineage(entry);
  const envelope = isRecord(lineage.round_transaction)
    ? lineage.round_transaction
    : isRecord(entry.round_transaction) ? entry.round_transaction : null;
  if (!envelope || !isRecord(envelope.snapshot)) return null;
  const round = entryRound(entry);
  if (round < 1) return null;
  const version = transactionSchemaVersionOf(envelope.snapshot);
  if (version !== null && version !== ROUND_TRANSACTION_SCHEMA_VERSION) {
    return { round, schemaVersion: version, envelope: "transaction" };
  }
  // v3.8.1: the PromptArtifact schema is versioned separately, and the
  // transaction parser rejects a snapshot whose artifact version it does
  // not know — dropping the whole round. Reporting only the transaction
  // version would let an artifact-version break delete committed history
  // silently, which is the one thing this function exists to prevent.
  const snapshot = envelope.snapshot as Record<string, unknown>;
  if (isRecord(snapshot.promptArtifact)) {
    const artifact = snapshot.promptArtifact;
    const artifactVersion = artifact.schemaVersion;
    if (typeof artifactVersion === "number" &&
        artifactVersion !== PROMPT_ARTIFACT_SCHEMA_VERSION) {
      return { round, schemaVersion: artifactVersion, envelope: "prompt_artifact" };
    }
    // v4.0.5: the same runtime whitelists the decoder uses. A malformed
    // optional invocation instruction is a legacy artifact, not accepted
    // silently.
    const validInstruction =
      artifact.currentUserInstruction === undefined ||
      (typeof artifact.currentUserInstruction === "string" &&
        artifact.currentUserInstruction.trim().length > 0);
    const validInvocationStart =
      typeof artifact.invocationStartRound === "number" &&
      Number.isInteger(artifact.invocationStartRound) &&
      artifact.invocationStartRound >= 1 &&
      typeof artifact.round === "number" &&
      artifact.invocationStartRound <= artifact.round &&
      (artifact.contextMode !== "fresh_invocation" ||
        artifact.invocationStartRound === artifact.round);
    const validAssistanceIds = artifact.operatorAssistanceRequestIds === undefined ||
      (Array.isArray(artifact.operatorAssistanceRequestIds) &&
        artifact.operatorAssistanceRequestIds.every(
          (id) => typeof id === "string" && id.length > 0));
    const validContextFields =
      (artifact.level === "l0" || artifact.level === "l1" || artifact.level === "l2") &&
      isPromptContextMode(artifact.contextMode) &&
      isPromptContextReason(artifact.contextReason) &&
      validInstruction &&
      validInvocationStart &&
      validAssistanceIds &&
      typeof artifact.attempt === "number" &&
      typeof artifact.round === "number";
    const contextIssue = validContextFields
      ? promptContextPairIssue({
          level: artifact.level,
          mode: artifact.contextMode,
          reason: artifact.contextReason,
          attempt: artifact.attempt,
          round: artifact.round,
        } as PromptContextPairInput)
      : "missing or malformed context boundary fields";
    if (contextIssue !== null) {
      return {
        round,
        schemaVersion: typeof artifactVersion === "number" ? artifactVersion : -1,
        envelope: "prompt_context",
      };
    }
  }
  // v3.9.1: an observation schema mismatch is also a hard break. The
  // transaction parser drops the whole round on it; report the loss here
  // instead of letting the round vanish from history.
  const observations = [
    ...(Array.isArray(snapshot.beforeEvidence) ? snapshot.beforeEvidence : []),
    ...(Array.isArray(snapshot.afterEvidence) ? snapshot.afterEvidence : []),
  ];
  for (const item of observations) {
    if (!isRecord(item)) {
      return { round, schemaVersion: -1, envelope: "observation" };
    }
    // v3.9.9: the SAME version judgment the transaction parser uses.
    const issue = observationVersionIssue(
      item.kind, item.schemaVersion, item.data, item.status);
    if (issue) {
      return {
        round,
        schemaVersion: issue.schemaVersion,
        envelope: "observation",
      };
    }
  }
  // v4.1.4: mirror the decoder's `dreams` rules. A current-version round
  // with a missing/malformed dream array, an over-cap dream patch, or a
  // rollback directive carrying dreams is legacy, never silent loss.
  const dreams = snapshot.dreams;
  if (!Array.isArray(dreams) ||
      dreams.length > LOOP_MEMORY_LIMITS.maxDreamsPerRound ||
      !dreams.every((patch) =>
        isLoopMemoryPatchStructure(
          patch, LOOP_MEMORY_LIMITS.dreamPatchMaxOperations)) ||
      (snapshot.kind === "rollback" && dreams.length > 0)) {
    return { round, schemaVersion: version ?? -1, envelope: "dreams" };
  }
  if (!validSources(snapshot as unknown as RoundTransactionSnapshot)) {
    return { round, schemaVersion: version ?? -1, envelope: "sources" };
  }
  // v4.1.2: the decoder's evaluation/recovery shape checks. Report them so
  // a current-version round cannot silently vanish from history.
  if (snapshot.kind === "rollback") {
    if (!isRecoveryDirective(snapshot.recovery)) {
      return {
        round,
        schemaVersion: version ?? -1,
        envelope: "recovery",
      };
    }
  } else if (snapshot.evaluation !== undefined &&
      (!isRecord(snapshot.evaluation) ||
       evaluationContractIssues(snapshot.evaluation).length > 0)) {
    return {
      round,
      schemaVersion: version ?? -1,
      envelope: "evaluation",
    };
  }
  return null;
}

export function legacyTransactionRounds(entries: unknown[]): LegacyRound[] {
  const out: LegacyRound[] = [];
  for (const entry of entries) {
    const round = legacyTransactionRound(entry);
    if (round) out.push(round);
  }
  return out.sort((a, b) => a.round - b.round);
}
