/** LoopForge-loop_compile — TypeScript protocol definitions.
 *
 * All types exchanged between the Main Agent and LoopForge flow through
 * these interfaces. This is the contract layer — no implementation logic.
 * The generated JSON Schema in `loopforge-protocol.json` is the complete,
 * machine-readable wire contract; `$defs` is the authoritative type set.
 */
// ── Enums ──────────────────────────────────────────────────────────────────
// Type-only import — erased at runtime, no dependency cycle with
// canonical-state.ts (which imports protocol.ts for its types).
export var AgentStatus;
(function (AgentStatus) {
    AgentStatus["OK"] = "ok";
    AgentStatus["ERROR"] = "error";
    AgentStatus["STALLED"] = "stalled";
})(AgentStatus || (AgentStatus = {}));
/** v4.1.0: the immutable workspace-boundary object version.
 *
 *  A boundary object is the physical encoding of one complete Git workspace
 *  boundary. It is not a second history and not a cognitive source: committed
 *  round/governance documents remain the only factual source, and the object
 *  is referenced by content hash from the documents that observed it. It
 *  deliberately excludes `dirty` display lists, checkpoint `contents` and the
 *  loop identity, so a before-phase observation and a before checkpoint that
 *  observed the same workspace share ONE object. */
export const WORKSPACE_BOUNDARY_SCHEMA_VERSION = 1;
/** v4.1.0: the checkpoint manifest version. The wire type, the store and the
 *  restore preflight all read this ONE constant. Version 2 replaced the inline
 *  boundary fingerprint map with a content-addressed `boundaryHash` reference. */
export const CHECKPOINT_SCHEMA_VERSION = 2;
export function makeGateDecision(overrides = {}) {
    return {
        gateId: "",
        kind: "user",
        approved: false,
        scope: [],
        note: "",
        decidedAt: new Date().toISOString(),
        actionHash: "",
        ...overrides,
    };
}
/** v3.9.2: The machine boundary the agent's files_changed report is compared
 *  against. Receipt-only; never persisted, never next-prompt input. */
export const FILES_RECONCILIATION_SCOPE = "tracked_and_non_ignored_untracked";
export function makeSelfEvaluation(overrides = {}) {
    return {
        outcome: "failed",
        output_summary: "",
        constraint_violations: [],
        should_continue: true,
        discovered_constraints: [],
        emerged_subtasks: [],
        subgoal_updates: [],
        execution_report: undefined,
        retracted_constraints: [],
        wrong_assumptions: [],
        open_questions: [],
        resolved_open_question_ids: [],
        worker_results: [],
        subtask_boundary: false,
        subtask_boundary_label: "",
        objective_refinement: undefined,
        blocker: undefined,
        retroactiveClaims: [],
        no_change_reason: undefined,
        memory_patch: undefined,
        context_request: undefined,
        ...overrides,
    };
}
export function makeLoopObjective(overrides = {}) {
    return {
        objective: "",
        success_criteria: [],
        hard_constraints: [],
        created_at_round: 1,
        loop_id: "",
        ...overrides,
    };
}
/** The operator acceptance carried by a committed transaction is the same
 *  immutable surface the compiler used to derive the objective. */
export function operatorAcceptanceFromObjective(objective) {
    return {
        task: objective.objective,
        success_criteria: [...objective.success_criteria],
        hard_constraints: [...objective.hard_constraints],
        ...(objective.criterion_bindings
            ? { criterion_bindings: structuredClone(objective.criterion_bindings) }
            : {}),
        ...(objective.bound_command_hashes
            ? { bound_command_hashes: { ...objective.bound_command_hashes } }
            : {}),
    };
}
export function makeSubGoal(overrides = {}) {
    return {
        id: "",
        description: "",
        status: "pending",
        declared_at_round: 0,
        status_changed_at_round: 0,
        priority: 0,
        ...overrides,
    };
}
export function makeConstraintMeta(overrides = {}) {
    return {
        id: "",
        text: "",
        last_violated_at_round: 0,
        source: "discovered",
        ...overrides,
    };
}
export function makeLoopRoundResult(overrides = {}) {
    return {
        round: 0,
        agentSuccessClaim: false,
        output_summary: "",
        constraint_violations: [],
        discovered_constraints: [],
        emerged_subtasks: [],
        subgoal_updates: [],
        execution_report: undefined,
        retracted_constraints: [],
        wrong_assumptions: [],
        open_questions: [],
        resolved_open_question_ids: [],
        worker_results: [],
        subtask_boundary: false,
        subtask_boundary_label: "",
        agentOutcome: "failed",
        blocker: undefined,
        retroactiveClaims: [],
        no_change_reason: undefined,
        ...overrides,
    };
}
export function makeLoopCompileRequest(overrides = {}) {
    return {
        loop_id: "",
        round: 1,
        task: "",
        loop_objective: null,
        constraints_from_plan: [],
        verification_flags: [],
        attempt: 1,
        consecutive_rejections: 0,
        rejection_notice: "",
        ...overrides,
    };
}
/** v4.0.5: the ONE runtime whitelist for context modes. The types above stay
 *  explicit string unions (the schema generator reads them); these arrays are
 *  the runtime legality boundary shared by the transaction decoder,
 *  committed-history validation and the MCP output schema. */
export const PROMPT_CONTEXT_MODES = [
    "fresh_invocation",
    "same_invocation",
    "same_round_retry",
];
/** v4.0.5: the ONE runtime whitelist for context reasons. See
 *  `PROMPT_CONTEXT_MODES`. */
export const PROMPT_CONTEXT_REASONS = [
    "first_round",
    "agent_requested",
    "agent_continuation",
    "recovery_redo",
    "enforcement_retry",
    "rejection_escalation",
    "invocation_recovery",
];
export function isPromptContextMode(value) {
    return PROMPT_CONTEXT_MODES.includes(value);
}
export function isPromptContextReason(value) {
    return PROMPT_CONTEXT_REASONS.includes(value);
}
/** v3.8.1: the artifact schema version lives next to the type it versions.
 *  The transaction envelope parser reads it, so the constant lives here rather
 *  than in the renderer.
 *
 *  v4.0.1: schema 7 removes the prompt-request effects. v4.0.2: schema 8 adds
 *  the derived context boundary and the optional Working Memory projection.
 *  v4.0.3: schema 9 adds the expanded Working Memory audit metadata. The
 *  Machine Evidence projection is rendered INTO the prompt text, not carried as
 *  a separate artifact field; the committed posture lives on the transaction
 *  result. v4.0.4: schema 10 renames the clean-context `contextMode` value to
 *  `fresh_invocation`. v4.0.5: schema 11 is ADDITIVELY extended — it adds the
 *  optional `currentUserInstruction` fact and the legal
 *  `invocation_recovery` reason. No required field was removed or renamed, so
 *  every 4.0.4 artifact still decodes; the shared decoder whitelists
 *  (`PROMPT_CONTEXT_MODES` / `PROMPT_CONTEXT_REASONS`) are the only legality
 *  boundary.
 *
 *  v4.0.6: schema 12 is a BREAKING shape break — the evaluation block renders
 *  `outcome` plus one `execution_report.claims` channel and the contract
 *  coverage requirement, and the old `success` / `agent_stop_reason` /
 *  `contract_transition` / `tests_reported` paths are gone. Older artifacts
 *  are a HARD break — a round whose artifact does not parse is not committed
 *  history, and `legacyTransactionRounds` reports the loss rather than letting
 *  it vanish. There is no migration.
 *
 *  v4.1.1: schema 13 replaces the optional Working Memory projection with the
 *  `loop_memory` section (the committed Loop Memory every prompt renders), the
 *  per-round `submission_guidance` projection is gone, and the REQUIRED
 *  `invocationStartRound` fact is added. */
export const PROMPT_ARTIFACT_SCHEMA_VERSION = 13;
export function makeLoopCompileResponse(overrides = {}) {
    return {
        status: AgentStatus.OK,
        prompt: "",
        recompile_level: "l2",
        constraints_active: [],
        constraints_retired: [],
        loop_id: "",
        round: 0,
        goal_id: "",
        loop_objective: null,
        sub_goals: [],
        constraint_metadata: [],
        warnings: [],
        error: "",
        state_file_content: undefined,
        prompt_artifact: undefined,
        ...overrides,
    };
}
export function makeEnforcementResult(overrides = {}) {
    return {
        action: "accept",
        reason: "",
        fix_instructions: "",
        check: "",
        ...overrides,
    };
}
// ── Governance events (v4.0.9) ──────────────────────────────────────────────
/** Committed, append-only, loop-level decisions made by LoopForge itself.
 *  They are factual documents, never rounds: they do not advance the round
 *  cursor, do not enter the branch walker, and carry no EvidencePosture, raw
 *  observations or Agent report. */
export const GOVERNANCE_EVENT_SCHEMA_VERSION = 1;
export function makeVerificationFlag(overrides = {}) {
    return {
        severity: "warn",
        field: "",
        check: "",
        detail: "",
        ...overrides,
    };
}
export function makeVerificationResult(overrides = {}) {
    return {
        verdict: "trusted",
        flags: [],
        machineBackedSuccess: false,
        ...overrides,
    };
}
export function makeExecutionReport(overrides = {}) {
    return {
        files_changed: [],
        claims: [],
        ...overrides,
    };
}
/** v3.9.1/v4.1.0: the Git observation's data schema. Version 1 was the
 *  dirty-files-only shape; version 2 inlined the complete workspace boundary;
 *  version 3 persists only the immutable boundary object reference. */
export const GIT_OBSERVATION_SCHEMA_VERSION = 3;
// ── Factory helpers ─────────────────────────────────────────────────────────
//# sourceMappingURL=protocol.js.map