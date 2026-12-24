/** Canonical cognitive state used to render both prompts and state projections.
 *
 * The canonical state is data, not Markdown. Prompt and state-file renderers
 * consume the same value so they cannot silently drift apart.
 */
import type { ConstraintMeta, CriterionStatus, EvidencePosture, LoopCompileRequest, LoopCompileResponse, LoopRoundResult, PromptContextMode, PromptContextReason, VerificationFlag } from "./protocol.js";
import type { CriterionVerificationBinding } from "./protocol.js";
import type { ConfiguredCapability } from "./protocol.js";
import type { LoopMemoryView } from "./protocol.js";
import { type OperatorAssistanceFact } from "./operator-assistance.js";
/** v4.0.3: schema 7 adds the previous/retry evidence posture, explicitly split
 *  reported progress/issues/warnings, compile context and Working Memory
 *  source counts. v4.0.4: schema 8 records the renamed context vocabulary
 *  (`fresh_invocation`) in the derived declaration and stateHash. v4.0.5:
 *  schema 9 adds the optional `currentUserInstruction` projection; schema 10
 *  (v4.0.6) makes the objective the WORKING objective, falls back to it for
 *  the Current Task, and removes the Agent-reported test counts.
 *  v4.1.4: schema 12 replaces the aggregated machine status with the last
 *  observed workspace-change round and renders Loop Memory source rounds.
 *  v4.1.5: schema 13 adds the current round's answered Operator Assistance
 *  projection. The state file is regenerated every round; an older file is a
 *  stale view, not a legacy document to decode. */
export declare const CANONICAL_STATE_SCHEMA_VERSION: 16;
/** v4.1.4: one committed governance rejection, as the state file's finding
 *  history lists it. Projected from the event; never re-derived. */
export interface RejectionFact {
    round: number;
    attempt: number;
    checkId: string;
    /** The gate's reason: an observed fact or declared combination that caused a retry. */
    reason: string;
    /** The stable `f-` ids of the attempt's findings. */
    findingIds: string[];
}
/** v4.0.5: the protected section's fixed authority note. The instruction is
 *  invocation input; it never edits the loop's objective or acceptance. */
export declare const CURRENT_USER_INSTRUCTION_AUTHORITY: string;
/** v3.9.4: the ONE active-constraint partition. `criteria` is the active
 *  success-criteria set; `hard` is the active hard set minus criteria;
 *  `other` is every remaining active constraint. The three groups are
 *  mutually exclusive and partition the active constraint texts that are
 *  rendered by the prompt/state file. */
export interface ActiveConstraintPartition {
    criteria: string[];
    hard: string[];
    other: string[];
}
export declare function partitionActiveConstraints(state: {
    successCriteria: ReadonlyArray<string>;
    hardConstraints: ReadonlyArray<string>;
    activeConstraints: ReadonlyArray<string>;
}): ActiveConstraintPartition;
/** v4.1.4: the ONE criterion row renderer. It states the Operator's declared
 *  `verify_with` relation and the latest Agent claim; no machine labels or
 *  status icons exist. */
export declare function formatCriterionRows(statuses: ReadonlyArray<CriterionStatus>, successCriteria: ReadonlyArray<string>): {
    lines: string[];
    ids: string[];
};
export interface CanonicalLoopState {
    schemaVersion: typeof CANONICAL_STATE_SCHEMA_VERSION;
    loopId: string;
    round: number;
    maxRounds: number;
    goalId: string;
    objective: string;
    operatorTask: string;
    currentTask: string;
    /** v4.0.5: the trimmed host-provided user instruction for this invocation.
     *  Conditional presence keeps state hashes unchanged when none was given.
     *  It is invocation input, never loop identity: it does not rewrite the
     *  objective, criteria, constraints or goal. */
    currentUserInstruction?: string;
    inputNotes?: string;
    successCriteria: string[];
    hardConstraints: string[];
    activeConstraints: string[];
    retiredConstraints: string[];
    /** v2.3: Per-constraint lifecycle metadata. */
    constraintMetadata: ConstraintMeta[];
    /** v4.1.1: the committed Loop Memory projection. ALWAYS present (an empty
     *  view on a first round), because every prompt renders it; it is a derived
     *  projection, never a second factual source and never persisted as its own
     *  store. */
    loopMemory: LoopMemoryView;
    /** v4.1.5: the current round's ANSWERED Operator Assistance exchanges, in
     *  reference order. Derived from committed Vault records; the state file
     *  renders the full bodies and provenance, the prompt renders a section
     *  reference (or the bodies when the state file is disabled). Never Loop
     *  Memory, never machine evidence, never carried to a later round. */
    operatorAssistance: OperatorAssistanceFact[];
    /** Current retry's enforcement notice. A protected protocol fact for the
     *  next prompt, not a committed history field. */
    rejectionNotice: string | null;
    /** Committed rollback recovery brief, present only in a recovery window.
     *  Derived from the pending directive; prompt and state file share it. */
    recoveryBrief?: string[];
    /** v4.0.3: the previous committed evaluation's evidence posture. The prompt
     *  and state file render it as Machine Evidence; it is never re-derived. */
    previousEvidencePosture?: EvidencePosture;
    /** v4.0.3: a fresh retry's transient posture (not committed). Rendered only
     *  as "rejected attempt (not committed)". */
    retryEvidencePosture?: EvidencePosture;
    /** The last committed postures (oldest → newest), at most 5.
     *  The state file's Evidence reference snapshot; the prompt carries only the
     *  previous round. */
    evidenceHistory?: EvidencePosture[];
    /** Committed rollback directives on the current branch. */
    recoveryHistory?: Array<{
        round: number;
        redoRound: number;
        targetCheckpointId: string;
        reason: string;
        /** Machine-observed files that differ from the checkpoint. */
        skippedFiles: string[];
        abandonedRounds: number[];
        memoryUpsertedIds: string[];
    }>;
    /** v4.0.3: compiler warnings — machine/compile facts, not Agent reports. */
    warnings: string[];
    /** The held retry's findings: the prompt's rejected-attempt section only. */
    verificationFlags: VerificationFlag[];
    /** v4.1.4: the committed governance rejection events, in event order — the
     *  state file's finding history. Present only when one exists. */
    rejectionHistory?: RejectionFact[];
    /** v4.1.4: Derived per-criterion rows (verify_with metadata + claim). */
    criterionStatuses: CriterionStatus[];
    /** v4.1.4: the latest committed round whose observation saw a workspace
     *  change; null when none is visible. A fact, never a stall verdict. */
    lastWorkspaceChangeRound: number | null;
    stateFilePath: string;
    /** v4.0.3: the compile/transport context. Attempt is derived context, not a
     *  committed fact. */
    context?: {
        round: number;
        attempt: number;
        mode: PromptContextMode;
        reason: PromptContextReason;
        /** The round this invocation began at; `<= round`. */
        invocationStartRound: number;
    };
    /** v4.1.4: the immutable Operator criterion bindings (metadata only). */
    criterionBindings?: CriterionVerificationBinding[];
    /** v3.8: The static verification capability (policy-derived). Unconditional:
     *  it is part of the round's verification context, so every state hash
     *  changes once, deliberately. */
    capability: ConfiguredCapability;
}
/** Deterministic JSON serialization used by state and prompt hashes. */
export declare function stableStringify(value: unknown): string;
export declare function hashCanonicalState(state: CanonicalLoopState): string;
/** v4.1.7: the full state hash a rendered state file declares about itself.
 *  `null` means the file is not one this runtime rendered (or was truncated
 *  before its preamble). This is display metadata, never proof that the
 *  body is current. */
export declare function declaredStateHash(markdown: string): string | null;
/** v3.9.7: the ONE constraint provenance label shared by the state file and
 *  the prompt. A discovered constraint is an Agent report, never a
 *  machine-verified fact. */
export declare function constraintProvenanceLabel(meta: ConstraintMeta | undefined): string;
/** Options that vary per render: the retry attempt (single version of the
 *  file across attempts is impossible — the attempt IS part of the derived
 *  view) and the recovery-window Recovery Brief lines (W5, present only
 *  while a committed Agent recovery directive is the current round's record). */
export interface StateFileRenderOptions {
    attempt?: number;
    recoveryBrief?: string[];
    /** v4.0.3: compile context when the caller built the state without one. */
    context?: CanonicalLoopState["context"];
}
/** Human/Agent-readable materialized view. It is always reproducible from the
 *  canonical state and is never consulted as transaction truth.
 *
 *  v3.8.1: this is where the diagnostics live — the progress dashboard, the
 *  criterion list, round stats, the FULL recurring-flag history and the phase
 *  history. The prompt carries only what the next round needs. */
export declare function renderCanonicalStateMarkdown(state: CanonicalLoopState, options?: StateFileRenderOptions): string;
export declare function createCanonicalLoopState(request: LoopCompileRequest, response: LoopCompileResponse, stateFilePath: string,
/** v3.3: Display-only derived data. Optional 4th param — callers that
 *  predate v3.3 stay on 3-arg calls. */
derived?: {
    /** v4.1.4: the latest committed round that observably changed the
     *  workspace. */
    lastWorkspaceChangeRound?: number | null;
    /** 3.9.3: the compile's ONE previous-round bundle. Structural subset of
     *  `PreviousRoundFacts` so this module never imports the compiler. When
     *  absent (direct/library callers) the request fields remain the
     *  fallback. */
    previousRound?: {
        result: LoopRoundResult | null;
        verificationFlags: VerificationFlag[];
        /** v3.9.5: true only when `result` came from a committed round view.
         *  Agent reports (wrong assumptions, blockers) enter the prompt/state
         *  projection only under this flag; a library fallback is in-flight. */
        committed?: boolean;
        /** v4.0.3: the committed view's persisted posture. */
        view?: {
            evidencePosture?: EvidencePosture | null;
        } | null;
    };
    /** v3.9.7: committed recovery brief, derived from the pending rollback
     *  directive. Conditional — absent outside a recovery window. */
    recoveryBrief?: string[];
    /** v4.1.1: the compiler's ONE Loop Memory derivation. This module never
     *  re-reads the Vault or re-interprets history. */
    loopMemory?: LoopMemoryView;
    inputNotes?: string;
    /** v4.0.3: the compile context boundary (derived by the compiler). */
    context?: CanonicalLoopState["context"];
    /** v4.1.1: recent committed postures and rollback directives for the
     *  state file's reference sections. */
    evidenceHistory?: EvidencePosture[];
    recoveryHistory?: CanonicalLoopState["recoveryHistory"];
    /** v4.1.4: committed governance rejection events (finding history). */
    rejectionHistory?: RejectionFact[];
    /** v4.1.5: the resolved answered Operator Assistance exchanges. The
     *  compiler resolves them from Vault records; this module never re-reads
     *  the Vault. */
    operatorAssistance?: OperatorAssistanceFact[];
}): CanonicalLoopState;
//# sourceMappingURL=canonical-state.d.ts.map