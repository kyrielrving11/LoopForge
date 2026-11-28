/** v4.1.2 — derive the ONE context boundary of a prompt delivery.
 *
 *  The Agent owns the semantic decision about the next round's context
 *  (`next_context`); LoopForge owns the deterministic boundaries and the
 *  derivation. The boundary decides prompt density:
 *
 *  - `fresh_invocation` → L2
 *  - `same_invocation` → L1
 *  - `same_round_retry` → L0
 *
 *  Density never decides the boundary. LoopForge never reads token counts,
 *  compression events, provider summaries or cache state.
 *
 *  This module is pure: no I/O, no policy, no randomness.
 */
import type { NextContext, PromptContextMode, PromptContextReason } from "./protocol.js";
import type { PromptLevel } from "./prompt-policy.js";
/** The one repeated-same-check rejection count that escalates to a clean
 *  invocation. Shared by the boundary, the compiler and the MCP lifecycle. */
export declare const REJECTION_ESCALATION_THRESHOLD = 2;
/** The round>1-without-a-committed-predecessor case cannot be resolved from
 *  committed facts. Callers fail closed instead of inventing a boundary. */
export declare class ContextBoundaryUnresolvedError extends Error {
    readonly code: "context_boundary_unresolved";
    constructor(round: number, detail?: string);
}
export interface ContextBoundaryInput {
    /** The logical round being compiled. */
    round: number;
    /** One-based attempt within the same logical round. */
    attempt: number;
    /** Existing same-check rejection streak. */
    consecutiveRejections: number;
    /** A committed rollback directive controls this round's redo. */
    recoveryBoundary: boolean;
    /** A committed evaluation round exists on the branch before this one. */
    hasPreviousCommittedRound: boolean;
    /** The last committed evaluation's Agent-chosen next context. It is
     *  required whenever a previous committed round exists; `null` fails
     *  closed instead of defaulting to continuation. */
    previousCommittedNextContext: NextContext | null;
    /** The host declared the original in-context invocation lost. Required —
     *  every caller states the fact explicitly, so no silent default can turn a
     *  cold handoff back into an in-context retry. */
    invocationRecovery: boolean;
}
export interface PromptContextBoundary {
    mode: PromptContextMode;
    reason: PromptContextReason;
}
export declare function levelForContext(mode: PromptContextMode): PromptLevel;
/** Fixed priority:
 *  1. attempt > 1, rejection streak >= threshold → fresh / rejection_escalation
 *  2. attempt > 1                              → same_round_retry / enforcement_retry
 *  3. recovery boundary                        → fresh / recovery_redo
 *  4. round 1, no prior committed round        → fresh / first_round
 *  5. round > 1, no prior committed round      → fail closed
 *  6. previous committed next_context = fresh  → fresh / agent_requested
 *  7. previous committed next_context = same   → same_invocation / agent_continuation
 *  8. a prior committed round with no legal
 *     next_context                              → fail closed
 *
 *  Overlay: when the host declared the invocation lost and the base boundary
 *  is not already fresh, it becomes fresh / invocation_recovery. A fresh base
 *  (first round, Agent-requested, recovery redo, rejection escalation) is
 *  never rewritten. */
export declare function derivePromptContextBoundary(input: ContextBoundaryInput): PromptContextBoundary;
export interface PromptContextPairInput {
    level: PromptLevel;
    mode: PromptContextMode;
    reason: PromptContextReason;
    attempt: number;
    round: number;
}
/** The ONE legality guard for a (level, contextMode, contextReason, attempt,
 *  round) tuple. Shared by the prompt assembler and the transaction decoder so
 *  an illegal pair can neither be produced nor read back.
 *
 *  Legal tuples:
 *  - fresh_invocation / L2 + first_round        (round 1, attempt 1)
 *  - fresh_invocation / L2 + agent_requested    (attempt 1, round > 1)
 *  - fresh_invocation / L2 + recovery_redo      (attempt 1)
 *  - fresh_invocation / L2 + rejection_escalation (attempt > 1)
 *  - fresh_invocation / L2 + invocation_recovery  (attempt > 1, or attempt 1
 *    and round > 1)
 *  - same_invocation / L1 + agent_continuation  (attempt 1, round > 1)
 *  - same_round_retry / L0 + enforcement_retry  (attempt > 1)
 *
 *  Returns a stable diagnostic, or null when the tuple is legal. Callers fail
 *  closed; nothing is silently corrected. */
export declare function promptContextPairIssue(input: PromptContextPairInput): string | null;
//# sourceMappingURL=context-boundary.d.ts.map