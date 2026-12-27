/** Shared round lifecycle used by Runtime and MCP adapters.
 *
 * The driver owns compile -> state projection -> before evidence and
 * after evidence -> transaction evaluation. Transport-specific concerns such
 * as heartbeats, executor deadlines, MCP leases, and response formatting stay
 * in their adapters.
 */

import { appendInput, newSources } from "./round-sources.js";
import { boundaryStoreFor, type LoopStore } from "./loop-store.js";
import { LoopForgeEngine } from "./engine.js";
import {
  captureEntrypointTrust,
  EvidenceCollector,
  type VerificationScope,
} from "./evidence-provider.js";
import type { MachineObservation } from "./protocol.js";
import type {
  WorkspaceCheckpointManifest,
} from "./protocol.js";
import type { BoundaryCapture } from "./git-boundary.js";
import { getPolicy } from "./policy.js";
import { CompileFailureError } from "./errors.js";
import type {
  LoopCompileRequest,
  LoopCompileResponse,
  OperatorAcceptance,
  PromptArtifact,
  SelfEvaluation,
  SubmissionDiagnostic,
} from "./protocol.js";
import { loadCommittedHistory } from "./history.js";
import type { CommittedHistory } from "./history.js";
import type { OperationHooks } from "./operation.js";
import {
  prepareRejectedAttempt,
  prepareRoundTransaction,
  rootBranchId,
  rebindHeldPrompt,
  RoundTransactionCoordinator,
} from "./round-transaction.js";
import type {
  RoundTransactionOutcome,
  RoundTransactionSnapshot,
} from "./round-transaction.js";
import {
  buildCheckpointRef,
  CHECKPOINT_MAX_PATHS,
  FileWorkspaceCheckpointStore,
} from "./workspace-checkpoint.js";

/** A pre-collected before baseline, used by the post-restore redo path. The
 *  boundary is the same pass's Git boundary, so the redo's own before-image
 *  is exactly the verified restored state. */
export interface PreparedBaseline {
  observations: MachineObservation[];
  boundary?: BoundaryCapture;
  /** Captured in the same workspace critical section as the baseline. */
  entrypointTrust?: Record<string, string>;
}

export interface PreparedRound {
  prompt: string;
  artifact?: PromptArtifact;
  level: "l0" | "l1" | "l2";
  evidenceBaseline: MachineObservation[];
  /** Round-start command entrypoint trust captured with before evidence. */
  entrypointTrust?: Record<string, string>;
  snapshot: RoundTransactionSnapshot;
  stateFileContent?: string;
  warnings?: string[];
  /** v3.0.1: The full compile response. Callers may cache it (e.g. for the
   *  typed projection) instead of recompiling for derived views. */
  compileResponse?: LoopCompileResponse;
}

export interface CompleteRoundInput {
  snapshot: RoundTransactionSnapshot;
  loopId: string;
  /** The owner+epoch allowed to commit this round. */
  lease: import("./lease.js").LeaseToken;
  /** v4.0.1: the pre-commit history the advance path already loaded. */
  history?: CommittedHistory;
  selfEval: SelfEvaluation;
  /** v3.8.3: trusted round-start entrypoint fingerprints (see RoundProcessInput). */
  entrypointTrust?: Record<string, string>;
  /** v3.9.1: normalization diagnostics and the submitted-field manifest. */
  normalizationDiagnostics?: SubmissionDiagnostic[];
  submittedFields?: string[];
  /** v4.1.0: the in-flight operation that owns the workspace mutex and the
   *  cancellation signal. After evidence settles the driver calls
   *  `preCommitGuard` (synchronous) immediately before `transaction.process`. */
  operation?: OperationHooks;
  /** v4.1.0: revalidates control + lease at the commit point, after the
   *  after-phase await. Must not perform I/O. */
  preCommitGuard?: () => void;
}

export interface CompletedRound {
  outcome: RoundTransactionOutcome;
  actualEvidence: MachineObservation[];
}

export interface CompleteRecoveryInput {
  snapshot: RoundTransactionSnapshot;
  loopId: string;
  /** The owner+epoch allowed to commit this directive. */
  lease: import("./lease.js").LeaseToken;
  /** v4.1.2: the request-phase snapshot, so the directive's memory patch is
   *  validated against its real base without a second history read. */
  history?: CommittedHistory;
  recovery: import("./protocol.js").RecoveryDirective;
  /** v4.1.0: same contract as CompleteRoundInput. */
  operation?: OperationHooks;
  preCommitGuard?: () => void;
}

export class RoundDriver {
  private readonly store: LoopStore;

  constructor(
    private readonly engine: LoopForgeEngine,
    store?: LoopStore,
    private readonly checkpointStore?: FileWorkspaceCheckpointStore,
  ) {
    this.store = store ?? engine.getStore();
  }

  async prepare(
    request: LoopCompileRequest,
    loopId: string,
    round: number,
    opts: {
      branchId?: string;
      operatorAcceptance?: OperatorAcceptance;
      first?: import("./protocol.js").TrustedInput;
      /** Post-restore baseline: compile only, do not capture again. */
      baseline?: PreparedBaseline;
      /** Set on the redo transaction after a verified restore. */
      restore?: RoundTransactionSnapshot["restore"];
      /** v4.1.0: cancellation + workspace mutex for the evidence phase. */
      operation?: OperationHooks;
      /** v4.1.0: the request's committed-history snapshot; avoids a second
       *  full Vault read inside the compiler. */
      history?: CommittedHistory;
    } = {},
  ): Promise<PreparedRound> {
    opts.operation?.guard();
    // v4.1.4: `prepare` covers a new round, a redo and a missing prompt — none
    // of them belongs to a held round, so none may inherit held dreams.
    // v4.1.5: the same rule applies to operator-assistance references: a new
    // round/redo never inherits the abandoned or previous round's exchanges.
    const empty = newSources(loopId, opts.branchId ?? rootBranchId(loopId), round);
    const sources = opts.first ? appendInput(empty, opts.first) : request.current_user_instruction?.trim()
      ? appendInput(empty, request.current_user_instruction) : empty;
    const freshRequest: LoopCompileRequest = {
      ...request,
      held_dreams: [],
      held_sources: sources,
      operator_assistance_request_ids: [],
    };
    delete freshRequest.pending_operator_assistance_request_id;
    let boundary: BoundaryCapture | undefined;
    let response: LoopCompileResponse;
    let evidenceBaseline: MachineObservation[];
    let entrypointTrust: Record<string, string> | undefined;
    if (opts.baseline) {
      // v4.0.3: the redo compile carries the verified-restore fact so the
      // Recovery Brief never hard-codes `restore verified`.
      response = this.compile(
        opts.restore ? { ...freshRequest, restore_verified: true } : freshRequest,
        opts.operatorAcceptance,
        opts.history,
      );
      evidenceBaseline = opts.baseline.observations;
      boundary = opts.baseline.boundary;
      entrypointTrust = opts.baseline.entrypointTrust;
      if (!entrypointTrust) {
        entrypointTrust = await this.withWorkspace(opts.operation, async () =>
          captureEntrypointTrust(getPolicy()),
        );
      }
      opts.operation?.guard();
    } else {
      // v3.0.1: compile (CPU-bound) and before-evidence collection (external
      // process spawns) run concurrently — the git/command spawns were the
      // latency tail behind the old compile-first, evidence-second order.
      // v3.9.7: the Git provider materializes the checkpoint before-image in
      // the SAME boundary pass; no second hash.
      // v4.1.0: the evidence phase is serialized workspace-wide; compile
      // stays outside the mutex and remains parallel.
      const [compiled, workspaceFacts] = await Promise.all([
        Promise.resolve().then(() =>
          this.compile(freshRequest, opts.operatorAcceptance, opts.history)),
        this.withWorkspace(opts.operation, async () => {
          const evidence = await this.collectEvidence(
            loopId,
            "before",
            { branchId: opts.branchId ?? rootBranchId(loopId), round, attempt: 1 },
            opts.operation,
            this.checkpointStore
              ? {
                  materializer: this.checkpointStore.createMaterializer(),
                  boundarySink: (captured) => { boundary = captured; },
                  maxPaths: CHECKPOINT_MAX_PATHS,
                }
              : undefined,
          );
          return {
            evidence,
            entrypointTrust: captureEntrypointTrust(getPolicy()),
          };
        }),
      ]);
      response = compiled;
      evidenceBaseline = workspaceFacts.evidence;
      entrypointTrust = workspaceFacts.entrypointTrust;
      // A pause/stop/shutdown during evidence must not install a snapshot or
      // write a manifest. The driver's caller also guards before persisting.
      opts.operation?.guard();
    }
    return this.finishPrepare(
      response,
      loopId,
      round,
      evidenceBaseline,
      { ...opts, sources },
      boundary,
      entrypointTrust,
    );
  }

  private compile(
    request: LoopCompileRequest,
    operatorAcceptance?: OperatorAcceptance,
    history?: CommittedHistory,
  ): LoopCompileResponse {
    const response = this.engine.invokeLoopCompile(
      request,
      {
        ...(operatorAcceptance ? { operatorAcceptance } : {}),
        ...(history ? { history } : {}),
      },
    );
    if (!response.prompt) {
      throw new CompileFailureError(
        response.error || "the compiler produced no prompt",
      );
    }
    // v4.1.7: compiling is pure. The derived state file is published by the
    // lifecycle only AFTER the authoritative session save succeeds, so a
    // failed save can never leave a new file beside an old held prompt.
    return response;
  }

  /** Compile a fresh prompt for a zero-commit enforcement retry. The logical
   * round ID and before-evidence snapshot remain stable; only attempt changes.
   * Rejection alone never changes conversation. */
  async prepareRetry(
    request: LoopCompileRequest,
    rejected: RoundTransactionSnapshot,
    rejectionNotice: string,
    opts: {
      invocationRecovery?: boolean;
      operation?: OperationHooks;
      history?: CommittedHistory;
    } = {},
  ): Promise<PreparedRound> {
    opts.operation?.guard();
    const retryAttempt = rejected.attempt + 1;
    const retryRequest = {
      ...request,
      round: rejected.round,
      attempt: retryAttempt,
      rejection_notice: rejectionNotice,
      // v4.1.1: an in-context retry keeps the invocation it continues; the
      // request carries the start round from the rejected artifact.
      ...(typeof rejected.promptArtifact?.invocationStartRound === "number"
        ? { invocation_start_round: rejected.promptArtifact.invocationStartRound }
        : {}),
      ...(opts.invocationRecovery
        ? { invocation_recovery: true }
        : {}),
      // v4.0.5: a rejected retry of a verified redo keeps the restore fact, so
      // the Recovery Brief can still state it was machine-verified.
      ...(rejected.restore ? { restore_verified: true } : {}),
      // v4.1.4: dreams belong to the ROUND, not to the rejected evaluation.
      // The retry prompt renders the held round's dreams unchanged; the
      // request is the only carrier (never `session.roundSnapshot`).
      held_dreams: rejected.dreams,
      constraints_from_plan: rejected.compiled?.planConstraints ?? [],
      held_sources: rejected.sources,
      held_before_count: rejected.beforeEvidence.length,
      held_observations: rejected.beforeEvidence,
      delivery_event: opts.invocationRecovery ? 'lost' : 'retry',
      // v4.1.5: the same round's answered operator exchanges ride the retry.
      operator_assistance_request_ids: [
        ...(rejected.operatorAssistanceRequestIds ?? []),
      ],
    } as LoopCompileRequest;
    delete retryRequest.pending_operator_assistance_request_id;
    const response = this.compile(
      retryRequest,
      rejected.operatorAcceptance,
      opts.history,
    );
    if (!response.prompt_artifact) {
      throw new CompileFailureError("the retry compiler produced no prompt artifact");
    }
    // v3.9.6: warnings live on the artifact; the session no longer mirrors
    // them, so a held prompt is self-contained across a restart. The
    // assembler owns `artifact.warnings`; the driver does not re-stamp it.
    const artifact: PromptArtifact = response.prompt_artifact;
    // v4.0.1: the compile response is the one source of the facts stamped at
    // commit. There is no second derivation from the objective or the rejected
    // attempt; a response missing them is a compile failure, not an input to
    // guess around.
    const compiled = response.compiled;
    const operatorAcceptance = response.operatorAcceptance;
    if (!compiled || !operatorAcceptance) {
      throw new CompileFailureError(
        "the retry compiler produced no compile facts or operator acceptance",
      );
    }
    const snapshot = prepareRejectedAttempt(
      rejected,
      artifact,
      compiled,
      operatorAcceptance,
    );
    return {
      prompt: response.prompt!,
      artifact,
      level: artifact.level,
      evidenceBaseline: rejected.beforeEvidence,
      snapshot,
      stateFileContent: response.state_file_content,
      warnings: response.warnings,
      compileResponse: response,
    };
  }

  /** v4.0.5: recompile the HELD retry prompt for the SAME logical round and
   * attempt. This is not a new attempt, a recovery or a round advance: it
   * compiles only, never collects before/after evidence, never writes a Vault
   * round and never changes attempt/round.
   *
   * Any held prompt keeps its context boundary. If the held artifact is
   * already `invocation_recovery`, the flag is re-applied even when this call
   * carries only a new instruction, so a cold-context prompt can never fall
   * back to `same_round_retry`. */
  async recompileHeld(
    request: LoopCompileRequest,
    held: RoundTransactionSnapshot,
    operation?: OperationHooks,
    history?: CommittedHistory,
  ): Promise<PreparedRound> {
    operation?.guard();
    if (held.phase !== "prompted" || !held.promptArtifact) {
      throw new CompileFailureError("no held prompt exists to recompile");
    }
    const reason = held.promptArtifact.contextReason;
    const preserveInvocationRecovery = !request.host_reopen && reason === "invocation_recovery";
    const restart = request.host_reopen ??
      (reason === "agent_restart_held" || reason === "next_request" ? reason : undefined);
    const compileRequest = {
      ...request,
      round: held.round,
      attempt: held.attempt,
      rejection_notice:
        request.rejection_notice || held.retryContext?.rejectionNotice || "",
      // v4.1.1: a recompiled retry keeps the invocation it continues.
      invocation_start_round: held.promptArtifact.invocationStartRound,
      ...(preserveInvocationRecovery || request.invocation_recovery === true
        ? { invocation_recovery: true }
        : {}),
      ...(held.restore ? { restore_verified: true } : {}),
      // v4.1.4: the held snapshot is the dream carrier. Reading
      // `session.roundSnapshot` here would race the candidate snapshot the
      // dream path is about to install (and would leak the OLD prompt's
      // dreams into the new compile).
      held_dreams: held.dreams,
      constraints_from_plan: held.compiled?.planConstraints ?? [],
      held_sources: held.sources,
      ...(restart ? { host_reopen: restart } : {}),
      held_before_count: held.beforeEvidence.length,
      held_observations: held.beforeEvidence,
      delivery_event: request.delivery_event ?? held.promptArtifact.delivery?.event,
      // v4.1.5: the held snapshot is also the operator-exchange carrier. A
      // respond/recovery compile adds `pending_operator_assistance_request_id`
      // on the request; the compiler appends it to this array.
      operator_assistance_request_ids: [
        ...(held.operatorAssistanceRequestIds ?? []),
      ],
    } as LoopCompileRequest;
    const response = this.compile(
      compileRequest,
      held.operatorAcceptance,
      history,
    );
    if (!response.prompt_artifact) {
      throw new CompileFailureError("the recompile produced no prompt artifact");
    }
    const artifact: PromptArtifact = response.prompt_artifact;
    const compiled = response.compiled;
    const operatorAcceptance = response.operatorAcceptance;
    if (!compiled || !operatorAcceptance) {
      throw new CompileFailureError(
        "the recompile produced no compile facts or operator acceptance",
      );
    }
    const snapshot = rebindHeldPrompt(
      held,
      artifact,
      compiled,
      operatorAcceptance,
    );
    return {
      prompt: response.prompt!,
      artifact,
      level: artifact.level,
      evidenceBaseline: held.beforeEvidence,
      snapshot,
      stateFileContent: response.state_file_content,
      warnings: response.warnings,
      compileResponse: response,
    };
  }

  private finishPrepare(
    response: LoopCompileResponse,
    loopId: string,
    round: number,
    evidenceBaseline: MachineObservation[],
    opts: {
      sources?: import("./protocol.js").RoundSources;
      branchId?: string;
      operatorAcceptance?: OperatorAcceptance;
      baseline?: PreparedBaseline;
      restore?: RoundTransactionSnapshot["restore"];
    } = {},
    boundary?: BoundaryCapture,
    entrypointTrust?: Record<string, string>,
  ): PreparedRound {
    const artifact: PromptArtifact | undefined = response.prompt_artifact;
    const observedGitBefore = evidenceBaseline.some(
      (observation) => observation.kind === "git" && observation.status === "observed",
    );
    let beforeCheckpointError:
      | { code: string; detail: string; at: number }
      | undefined;
    let manifest: WorkspaceCheckpointManifest | undefined;
    if (boundary?.materializationError) {
      beforeCheckpointError = {
        ...boundary.materializationError,
        at: Date.now(),
      };
    } else if (boundary &&
        Object.keys(boundary.fingerprints).length > CHECKPOINT_MAX_PATHS) {
      beforeCheckpointError = {
        code: "too_many_paths",
        detail: `boundary has more than ${CHECKPOINT_MAX_PATHS} paths`,
        at: Date.now(),
      };
    } else if (boundary && this.checkpointStore) {
      try {
        manifest = this.checkpointStore.persistManifest(round, "before", boundary);
      } catch (error) {
        beforeCheckpointError = {
          code: "checkpoint_write_failed",
          detail: String(error),
          at: Date.now(),
        };
      }
    } else if (observedGitBefore) {
      // A Git-observed transaction owes a before-image or an explicit error.
      beforeCheckpointError = {
        code: this.checkpointStore ? "boundary_unavailable" : "store_unavailable",
        detail: this.checkpointStore
          ? "the before-phase Git boundary was not materialized"
          : "no workspace checkpoint store is configured",
        at: Date.now(),
      };
    }
    // v4.0.1: compile facts and the operator surface come directly from the
    // compile response. The driver never re-derives either one.
    const compiled = response.compiled;
    const operatorAcceptance = response.operatorAcceptance;
    if (!compiled || !operatorAcceptance) {
      throw new CompileFailureError(
        "the compiler produced no compile facts or operator acceptance",
      );
    }
    const snapshot = prepareRoundTransaction(
      loopId,
      round,
      evidenceBaseline,
      artifact,
      {
        ...(opts.branchId ? { branchId: opts.branchId } : {}),
        ...(operatorAcceptance ? { operatorAcceptance } : {}),
        compiled,
        ...(beforeCheckpointError ? { beforeCheckpointError } : {}),
      },
    );
    if (opts.sources) snapshot.sources = opts.sources;
    if (manifest) {
      snapshot.beforeCheckpoint = buildCheckpointRef(manifest, {
        transactionId: snapshot.transactionId,
        branchId: snapshot.branchId,
      });
      // prepareRoundTransaction records `store_unavailable` when no ref was
      // supplied at construction; the ref above supersedes that placeholder.
      delete snapshot.beforeCheckpointError;
    }
    if (opts.restore) snapshot.restore = opts.restore;
    return {
      prompt: response.prompt!,
      artifact,
      level: artifact?.level ?? "l2",
      evidenceBaseline,
      ...(entrypointTrust ? { entrypointTrust } : {}),
      snapshot,
      stateFileContent: response.state_file_content,
      warnings: response.warnings,
      compileResponse: response,
    };
  }

  /** The ONE coordinator construction for a write. The engine is not a write
   *  dependency. */
  private coordinator(): RoundTransactionCoordinator {
    return new RoundTransactionCoordinator(this.store);
  }

  async complete(input: CompleteRoundInput): Promise<CompletedRound> {
    const transaction = this.coordinator();
    const recovered = transaction.recover(input.snapshot);
    if (recovered) return { outcome: recovered, actualEvidence: recovered.snapshot.afterEvidence ?? [] };
    const history = input.history ?? loadCommittedHistory(this.store, input.loopId);
    const normalized = transaction.validate({ ...input, history });
    // v4.1.4: the round-start entrypoint baseline lets a command observation
    // keep an entrypoint deleted during the round (a recorded change).
    const { branchId, round, attempt } = input.snapshot;
    const actualEvidence = await this.withWorkspace(input.operation, () =>
      this.collectEvidence(input.loopId, "after", { branchId, round, attempt }, input.operation,
        input.entrypointTrust ? { entrypointTrust: input.entrypointTrust } : undefined));
    // The commit point is synchronous. Revalidate control + lease HERE, after
    // the evidence await and immediately before the transaction runs.
    input.preCommitGuard?.();
    input.operation?.guard();
    const outcome = transaction.process({
      snapshot: input.snapshot,
      lease: input.lease,
      // v4.1.2: the commit path always sees the committed branch so the
      // transaction can validate the memory patch against its real base.
      history,
      selfEval: normalized.evaluation,
      actualEvidence,
      entrypointTrust: input.entrypointTrust,
      normalizationDiagnostics: [...(input.normalizationDiagnostics ?? []), ...normalized.diagnostics],
      submittedFields: input.submittedFields ?? normalized.submittedFields,
    });
    return { outcome, actualEvidence };
  }

  /** Recovery consumes the verified backup and never runs ordinary after commands. */
  async completeRecovery(input: CompleteRecoveryInput): Promise<CompletedRound> {
    const actualEvidence: MachineObservation[] = [];
    input.preCommitGuard?.();
    input.operation?.guard();
    const recovery = input.recovery;
    const outcome = this.coordinator().commitRecovery({
      snapshot: input.snapshot,
      loopId: input.loopId,
      recovery,
      actualEvidence,
      lease: input.lease,
      ...(input.history ? { history: input.history } : {}),
    });
    return { outcome, actualEvidence };
  }

  recover(snapshot: RoundTransactionSnapshot): RoundTransactionOutcome | null {
    return this.coordinator().recover(snapshot);
  }

  /** v4.1.0: workspace-mutating/observing phases run under the process-wide
   *  mutex. The mutex is never passed to a provider: providers only receive
   *  the merged cancellation signal. */
  private withWorkspace<T>(
    operation: OperationHooks | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    return operation ? operation.withWorkspace(fn) : fn();
  }

  private async collectEvidence(
    loopId: string,
    phase: "before" | "after",
    verificationScope: VerificationScope,
    operation?: OperationHooks,
    opts?: {
      materializer?: import("./git-boundary.js").BoundaryMaterializer;
      boundarySink?: (boundary: BoundaryCapture) => void;
      maxPaths?: number;
      entrypointTrust?: Record<string, string>;
    },
  ): Promise<MachineObservation[]> {
    const providers = [...getPolicy().evidence.providers];
    const evidence = await EvidenceCollector.fromPolicy().collectAsync({
      loopId,
      phase,
      verificationScope,
      boundaryStore: boundaryStoreFor(this.store, loopId),
      ...(operation ? { signal: operation.signal } : {}),
      ...(opts?.materializer ? { materializer: opts.materializer } : {}),
      ...(opts?.boundarySink ? { boundarySink: opts.boundarySink } : {}),
      ...(opts?.maxPaths !== undefined ? { maxPaths: opts.maxPaths } : {}),
      ...(opts?.entrypointTrust ? { entrypointTrust: opts.entrypointTrust } : {}),
    });
    for (const name of providers) {
      if (!evidence.some(o => o.phase === phase && o.providerId === name)) {
        throw new Error(`Missing ${phase} observation for enabled provider: ${name}`);
      }
    }
    return evidence;
  }
}
