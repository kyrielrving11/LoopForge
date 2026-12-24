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
    restart?: import("./protocol.js").HeldRestart;
}
export interface PromptContextBoundary {
    mode: PromptContextMode;
    reason: PromptContextReason;
}
export declare function levelForContext(mode: PromptContextMode): PromptLevel;
/** A retry retains the conversation at any attempt. Only a verified host
 * transition can override the ordinary boundary of a held round. */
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
 *  - fresh_invocation / L2 + agent_restart_held or next_request (any held attempt)
 *  - fresh_invocation / L2 + invocation_recovery  (attempt > 1, or attempt 1
 *    and round > 1)
 *  - same_invocation / L1 + agent_continuation  (attempt 1, round > 1)
 *  - same_round_retry / L0 + enforcement_retry  (attempt > 1)
 *
 *  Returns a stable diagnostic, or null when the tuple is legal. Callers fail
 *  closed; nothing is silently corrected. */
export declare function promptContextPairIssue(input: PromptContextPairInput): string | null;
//# sourceMappingURL=context-boundary.d.ts.map