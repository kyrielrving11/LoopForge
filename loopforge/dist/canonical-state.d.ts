/** Canonical cognitive state used to render both prompts and state projections.
 *
 * The canonical state is data, not Markdown. Prompt and state-file renderers
 * consume the same value so they cannot silently drift apart.
 */
import type { ConstraintMeta, CriterionStatus, EvidencePosture, RecurringFlag, LoopCompileRequest, LoopCompileResponse, LoopRoundResult, PromptContextMode, PromptContextReason, SubGoal, VerificationFlag } from "./protocol.js";
import type { ActiveContractView } from "./round-contract.js";
import type { ContractItemStatusView } from "./contract-items.js";
import type { ConfiguredCapability } from "./protocol.js";
import type { RoundFacts } from "./round-facts.js";
import type { LoopMemoryView } from "./protocol.js";
/** v4.0.3: schema 7 adds the previous/retry evidence posture, explicitly split
 *  reported progress/issues/warnings, compile context and Working Memory
 *  source counts. v4.0.4: schema 8 records the renamed context vocabulary
 *  (`fresh_invocation`) in the derived declaration and stateHash. v4.0.5:
 *  schema 9 adds the optional `currentUserInstruction` projection; schema 10
 *  (v4.0.6) makes the objective the WORKING objective, falls back to it for
 *  the Current Task, and removes the Agent-reported test counts. The state
 *  file is regenerated every round; an older file is a stale view, not a
 *  legacy document to decode. */
export declare const CANONICAL_STATE_SCHEMA_VERSION: 11;
/** v4.0.5: the ONE wording for "the host supplied no instruction". Prompt and
 *  state file both render it; neither infers an instruction from the old task
 *  or transcript. */
export declare const CURRENT_USER_INSTRUCTION_NOT_PROVIDED = "not provided for this invocation (the Objective and Current Task remain operative).";
/** v4.0.5: the protected section's fixed authority note. The instruction is
 *  invocation input; it never edits the loop's objective or acceptance. */
export declare const CURRENT_USER_INSTRUCTION_AUTHORITY: string;
/** v3.7.1: Presentation view of sub-goals shared by prompts and the state
 *  file (one derivation, no second copy). Only ACTIVE items render as rows
 *  — pending/in_progress/blocked — ordered blocked → in_progress → pending
 *  (priority ascending, then most recently changed first) and trimmed to
 *  `cap`. done/canceled never render as items: they stay in the vault, in
 *  replay, and in these counts. */
export declare function activeSubGoalView(subGoals: SubGoal[], cap: number): {
    active: SubGoal[];
    activeTotal: number;
    done: number;
    canceled: number;
    total: number;
};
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
/** v3.9.4: the ONE criterion row renderer for the normative prompt section.
 *  It consumes the same `successCriteria`/`criterionStatuses` pair the state
 *  file and submission boundary use, and reports the exact ids it emitted so
 *  prompt coverage can prove them. */
export declare function formatCriterionRows(statuses: ReadonlyArray<CriterionStatus>, successCriteria: ReadonlyArray<string>): {
    lines: string[];
    ids: string[];
};
/** v3.9.4: the ONE active-sub-goal formatter shared by the prompt and the
 *  state file. Rows past `cap` lose their descriptions but NEVER their ids:
 *  the overflow line lists every remaining `sg-*`. */
export declare function formatActiveSubGoals(subGoals: ReadonlyArray<SubGoal>, round: number, cap?: number): {
    lines: string[];
    ids: string[];
};
/** v3.3/v3.9.7: provider-neutral machine progress over the last committed
 *  rounds. Display-only companion to the stall signal. Optional: absent for
 *  an incomplete window or when no progress provider participated. */
export interface MachineStatus {
    windowRounds: number;
    machineProgress: "changed" | "unchanged" | "unknown" | "not_applicable";
    changedRounds: number;
    providers: string[];
}
export interface CanonicalLoopState {
    schemaVersion: typeof CANONICAL_STATE_SCHEMA_VERSION;
    loopId: string;
    round: number;
    maxRounds: number;
    goalId: string;
    objective: string;
    currentTask: string;
    /** v4.0.5: the trimmed host-provided user instruction for this invocation.
     *  Conditional presence keeps state hashes unchanged when none was given.
     *  It is invocation input, never loop identity: it does not rewrite the
     *  objective, criteria, constraints, contract or goal. */
    currentUserInstruction?: string;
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
    /** v4.0.3: Agent-reported blockers (`blocker` + constraint violations).
     *  Explicitly distinct from compiler warnings. */
    reportedIssues: string[];
    /** v4.0.3: compiler warnings — machine/compile facts, not Agent reports. */
    warnings: string[];
    verificationFlags: VerificationFlag[];
    /** v2.2: Structured sub-goals with compiler-managed lifecycle. */
    subGoals: SubGoal[];
    /** v3.2: Derived per-criterion status (goal → criteria → evidence view). */
    criterionStatuses: CriterionStatus[];
    /** v3.8.1: THE repeated-fact list (see RecurringFlag). One derivation
     *  replaces the former Lessons list and the rolling summary's
     *  "recurring_issues" window; renderers filter it. */
    recurringFlags: RecurringFlag[];
    stateFilePath: string;
    /** v4.0.3: Agent-reported progress. Every field is a claim; the Machine
     *  Evidence section is the machine side. */
    reportedProgress: {
        criteriaMet: string[];
        criteriaRemaining: string[];
        /** The same claim set, named for the state-file "remaining" section. */
        agentReportedRemaining: string[];
        filesChanged: string[];
    };
    /** v4.0.3: stable `oq-` ids the last committed round reported as resolved.
     *  Agent report — display only; Working Memory removes the matching open
     *  questions. Bounded at render time. */
    resolvedOpenQuestionIds?: string[];
    /** v4.0.3: the compile/transport context. Attempt is derived context, not a
     *  committed fact. */
    context?: {
        round: number;
        attempt: number;
        mode: PromptContextMode;
        reason: PromptContextReason;
        /** v4.1.1 (D5): the round this invocation began at; `<= round`. */
        invocationStartRound: number;
    };
    /** v3.3: Machine git-motion cross-check for the progress dashboard.
     *  Conditional presence: absent when no committed git snapshots exist. */
    machineStatus?: MachineStatus;
    /** v3.4: The ACTIVE Round Contract this round executes under —
     *  compile-derived from committed rounds (never the submission's own
     *  round_contract, which is a proposal for the NEXT round). Conditional
     *  presence: absent without an active contract — keeps state hashes
     *  byte-identical for contract-less rounds. */
    roundContract?: ActiveContractView;
    /** v3.8: The derived item statuses of the ACTIVE contract — the runtime's
     *  statement about what the agent claimed under it. Conditional presence:
     *  absent without an active contract. */
    contractItemStatuses?: ContractItemStatusView;
    /** v3.8: The static verification capability (policy-derived). Unconditional:
     *  it is part of the round's verification context, so every state hash
     *  changes once, deliberately. */
    capability: ConfiguredCapability;
}
/**
 * The active contract is the Current Task only when the runtime has a
 * machine-verifiable contract capability and this invocation did not provide
 * an explicit instruction.  The contract remains a separately rendered
 * committed fact in every other case; this helper keeps prompt and state-file
 * projections on the same rule as state construction.
 */
export declare function contractDrivesCurrentTask(state: Pick<CanonicalLoopState, "roundContract" | "currentUserInstruction" | "capability">): boolean;
/** Deterministic JSON serialization used by state and prompt hashes. */
export declare function stableStringify(value: unknown): string;
export declare function hashCanonicalState(state: CanonicalLoopState): string;
/** v3.9.7: the ONE constraint provenance label shared by the state file and
 *  the prompt. A discovered/preserved constraint is an Agent report, never a
 *  machine-verified fact. */
export declare function constraintProvenanceLabel(meta: ConstraintMeta | undefined): string;
/** v3.8.1: the one-line phase position — which phase the loop is in, and how
 *  far the next boundary is.
 *
 *  This is all that survives of v3.3's "roadmap": of its four lines, three
 *  (met/remaining criteria with ids, sub-goal activity) were already rendered
 *  in full by the sections that own them. Returns "" when no milestone exists,
 *  so the caller renders no section at all — bare position is already in the
 *  prompt header.
 *
 *  Shared by the state-file and prompt renderers so they cannot drift apart
 *  (module contract above). Presentation only; never feeds enforcement. */
/** v3.3/v3.4: Render the ACTIVE Round Contract body — the single formatting
 *  source shared by prompts and the state file (module contract above). When
 *  contract verification is available and no explicit invocation instruction
 *  overrides it, this body is the Current Task; otherwise it is rendered as
 *  the separate Active Round Contract section. The original objective lives
 *  in the Objective section. Empty arrays render no line. */
export interface FormattedRoundContract {
    text: string;
    /** IDs this rendering actually emitted (contract id + item ids). */
    emittedIds: string[];
}
export declare function formatRoundContractWithIds(contract: ActiveContractView,
/** v3.8: the derived item statuses. When given, each item renders with its
 *  machine status — the agent sees the verification debt in its own task. */
statuses?: ContractItemStatusView | null): FormattedRoundContract;
/** Backwards-compatible text-only view used by the state file. */
export declare function formatRoundContract(contract: ActiveContractView, statuses?: ContractItemStatusView | null): string;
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
    machineStatus?: MachineStatus;
    /** v3.8.1: the contract-fact bundle — the ACTIVE Round Contract (drives
     *  the Current Task; never the submission's own `round_contract` field,
     *  which is a proposal for the NEXT round), its derived item statuses, and
     *  the machine-verified sub-goal facts, all from ONE `deriveRoundFacts`
     *  call. Taking them as a bundle makes it structurally impossible to
     *  assemble a state out of values derived over different history windows —
     *  v3.4/v3.8 passed them as three independent options. */
    roundFacts?: RoundFacts;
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
    /** v4.0.3: the compile context boundary (derived by the compiler). */
    context?: CanonicalLoopState["context"];
}): CanonicalLoopState;
//# sourceMappingURL=canonical-state.d.ts.map