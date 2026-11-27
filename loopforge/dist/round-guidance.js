/** v4.1.1: the ONE runtime source of round-boundary and context-boundary
 *  guidance.
 *
 *  The compiled prompt footer, the MCP server instructions, the tools/list
 *  `contextMode` description, the state file and the Explain view read these
 *  constants. The Forge skill keeps only the definitions and a pointer; it
 *  must not grow a second copy of the executable sizing rules.
 *
 *  `HOST_INVOCATION_CONTRACT` is server-density prose only: the per-round
 *  prompt footer carries the Agent action surface, not the host runtime
 *  contract. `CONTEXT_MODE_DESCRIPTION` is the ONE tools/list description.
 *
 *  This module is pure: no I/O, no policy, no time, no randomness.
 */
export const ROUND_BOUNDARY_PRINCIPLE = "One round is a work slice with before/after evidence, not file/token/commit " +
    "count.";
export const ROUND_BOUNDARY_SIZING = "Keep coupled work together; split when unsafe to verify.";
export const ROUND_BOUNDARY_SUBMISSION = "Agent chooses continuation via should_continue; a stopping round ends the " +
    "loop, a rejection retries the round (+1), maxRounds stops.";
export const ROUND_BOUNDARY_NON_BOUNDARIES = "Time, invocation/session/stage changes, redelivery, checkpoints, restores, " +
    "status, resume and unpause do not end rounds.";
/** The ONE routing instruction for a lost invocation. The L1/L0 self check
 *  (`renderInvocationLostCheck`) and the server-density continuity rules
 *  (`CONTEXT_CONTINUITY_RULES`) both append it after their own lead-in, so the
 *  route cannot drift between the prompt and the server instructions.
 *  LoopForge — not the Agent — recompiles the same round/attempt in clean
 *  context. */
export const ROUND_BOUNDARY_INVOCATION_LOST = "call loopforge_resume(loopId, invocationLost: true): LoopForge recompiles " +
    "the same logical round and attempt as a clean-context invocation_recovery " +
    "prompt; never carry an in-context prompt into a new model conversation.";
/** The per-prompt self check rendered in a continuing invocation (L1/L0).
 *  A stateless host that starts a new conversation must declare the loss
 *  (D11); this prompt is the only place it can notice. */
export function renderInvocationLostCheck(invocationStartRound) {
    return `This conversation should already contain the prompt for round ` +
        `${invocationStartRound}. If it does not, the invocation is gone: ` +
        ROUND_BOUNDARY_INVOCATION_LOST;
}
/** The ONE rendering of the invocation-duration fact (D5). The prompt header
 *  and the state file both call it, so the two surfaces cannot count the same
 *  invocation differently. */
export function renderInvocationSpan(round, invocationStartRound) {
    return `started round ${invocationStartRound}; ` +
        `${round - invocationStartRound + 1} round(s) so far`;
}
/** v4.0.7: the ONE host invocation contract. It separates the cleared model
 *  conversation from the warm host runtime and states what LoopForge does not
 *  manage. It is rendered at server density only; the per-round prompt footer
 *  does not repeat it. */
export const HOST_INVOCATION_CONTRACT = "Clean context starts a new model conversation, not a new host or tool " +
    "runtime: do not carry the previous model transcript, tool outputs or " +
    "uncommitted reasoning into it. Keep the same loopId, logical session and " +
    "modified workspace; a host process that stays alive may keep the MCP " +
    "connection and tool processes warm and the installed skill files " +
    "available, while the host holds the submissionHandle for tool calls. " +
    "A warm runtime is not model memory: the new conversation knows only what " +
    "this prompt and the host's stable environment provide. LoopForge does not " +
    "manage provider prompt/KV caches or implicit model habits and neither " +
    "clears nor relies on them. Host-native memory (CLAUDE.md/AGENTS.md or " +
    "provider memory) is the host's environment: LoopForge never reads, " +
    "imports, exports or writes it, never mirrors Loop Memory into it, and does " +
    "not depend on it for loop continuity. Only committed facts, Loop Memory " +
    "and the projections LoopForge returns for this invocation are guaranteed; " +
    "anything else that must survive belongs to explicit host configuration, " +
    "not a LoopForge fact.";
/** v4.1.1: the ONE tools/list description of PromptContextMode. tools.ts
 *  imports it so the wire description and the runtime prose cannot drift. */
export const CONTEXT_MODE_DESCRIPTION = "The derived context boundary of the returned prompt, projected from its " +
    "PromptArtifact. fresh_invocation starts a new model conversation, not a " +
    "host runtime: the previous transcript, tool outputs and uncommitted " +
    "reasoning are not carried; the invocation keeps the same loopId, logical " +
    "session and workspace. It covers first_round, agent_requested (the " +
    "previous committed round carried context_request), recovery_redo, " +
    "rejection_escalation and invocation_recovery. same_invocation " +
    "(agent_continuation) continues the current conversation for the next " +
    "round (the default); the Agent opts into fresh_invocation with " +
    "context_request. same_round_retry " +
    "(enforcement_retry) continues the original invocation below the repeated " +
    "same-check rejection threshold. The boundary decides prompt density (L2 / " +
    "L1 / L0); density never decides the boundary. LoopForge does not read " +
    "token counts, compression events, provider summaries or cache state, and " +
    "does not manage provider prompt/KV caches or implicit model habits. Read " +
    "contextReason for the specific case.";
/** The host execution contract. It names the three context strategies:
 *  clean context, in-context continuation and in-context repair. */
export const CONTEXT_CONTINUITY_RULES = "A fresh invocation is not a new loop: reuse the same loopId and workspace. " +
    "It may describe the same logical round (an escalated retry or a recovered " +
    "invocation) or the next round; it is the context boundary, not the round " +
    "boundary. Clean context is not a workspace reset: the current modified " +
    "workspace continues. " +
    HOST_INVOCATION_CONTRACT + " " +
    "A normal next round continues the current conversation (same_invocation); " +
    "the Agent may instead submit context_request: \"fresh_invocation\" to have " +
    "the next round start clean. Loop Memory and current governance carry over " +
    "either way; the transcript does not. Below the repeated same-check " +
    "rejection threshold, continue the original invocation and inject the " +
    "rejection notice and findings. If that invocation (or the conversation a " +
    "same_invocation prompt continues) is gone, " +
    ROUND_BOUNDARY_INVOCATION_LOST + " At the " +
    "rejection escalation threshold, start a clean model conversation with the " +
    "retry notice, findings, rejected-attempt posture and Loop Memory. That " +
    "posture describes the rejected attempt, not the current workspace; inspect " +
    "the current workspace before acting. A retry inside a recovered redo keeps " +
    "its Recovery Brief. A held prompt, checkpoint, restore, status, resume or " +
    "unpause never advances or resets the round. If the loopId or prompt is " +
    "lost, use loopforge_status view=all and loopforge_resume; do not call " +
    "loopforge_start for an existing objective. A stopped loop is terminal; " +
    "resume does not reopen it.";
/** Render the runtime guidance.
 *
 *  - `prompt` renders the boundary principle, sizing, submission and
 *    non-boundary rules. A `same_round_retry` already explained its single
 *    logical round in the retry section, so only submission and non-boundary
 *    rules are repeated.
 *  - `server` renders the same rules plus the host context-continuity
 *    contract. */
export function renderRoundGuidance(density, contextMode) {
    if (density === "prompt") {
        if (contextMode === "same_round_retry") {
            return [
                ROUND_BOUNDARY_SUBMISSION,
                ROUND_BOUNDARY_NON_BOUNDARIES,
            ].join("\n");
        }
        return [
            ROUND_BOUNDARY_PRINCIPLE,
            ROUND_BOUNDARY_SIZING,
            ROUND_BOUNDARY_SUBMISSION,
            ROUND_BOUNDARY_NON_BOUNDARIES,
        ].join("\n");
    }
    return [
        ROUND_BOUNDARY_PRINCIPLE,
        ROUND_BOUNDARY_SIZING,
        ROUND_BOUNDARY_SUBMISSION,
        ROUND_BOUNDARY_NON_BOUNDARIES,
        CONTEXT_CONTINUITY_RULES,
    ].join("\n");
}
/** Human-readable strategy label for one context boundary. JSON/artifacts keep
 *  the enum values; every human surface uses this ONE mapping.
 *
 *  `recoveryBoundary` means a committed rollback directive governs this
 *  compile. A repeated rejection can escalate a retried redo; the label must
 *  keep the recovery-lesson fact instead of dropping it. `attempt` tells an
 *  invocation recovery of a held retry (attempt > 1, retry lessons exist)
 *  from the recovery of a lost same_invocation prompt (attempt 1, none). */
export function formatContextBoundaryLabel(mode, reason, options = {}) {
    if (mode === "same_invocation") {
        return "in-context continuation (same_invocation; agent_continuation)";
    }
    if (mode === "same_round_retry") {
        return "in-context repair (same_round_retry; enforcement_retry; continue " +
            "original invocation if alive; lessons injected)";
    }
    if (reason === "agent_requested") {
        return "clean context — agent requested (fresh_invocation; " +
            "agent_requested; Loop Memory and governance carried)";
    }
    if (reason === "rejection_escalation") {
        return options.recoveryBoundary
            ? "clean context repair + recovery retry (fresh_invocation; " +
                "rejection_escalation; recovery lessons carried)"
            : "clean context repair (fresh_invocation; rejection_escalation; same " +
                "logical round; rejected posture is attempt-time only)";
    }
    if (reason === "invocation_recovery") {
        // A lost same_invocation prompt (attempt 1) has no rejected attempt, so
        // there are no retry lessons to claim. Its base boundary is never a
        // recovery redo (a redo is already clean context), so no recovery variant.
        if ((options.attempt ?? 1) <= 1) {
            return "clean context — invocation recovery (fresh_invocation; " +
                "invocation_recovery; same logical round; Loop Memory and governance " +
                "carried)";
        }
        return options.recoveryBoundary
            ? "clean context repair + invocation recovery + recovery retry " +
                "(fresh_invocation; invocation_recovery; same logical round; " +
                "retry and recovery lessons carried)"
            : "clean context repair + invocation recovery (fresh_invocation; " +
                "invocation_recovery; same logical round; retry lessons carried)";
    }
    if (reason === "recovery_redo") {
        return "clean context after restore (fresh_invocation; recovery_redo; " +
            "lessons carried)";
    }
    if (reason === "first_round") {
        return "clean context — first round (fresh_invocation)";
    }
    // Unreachable for a legal tuple (promptContextPairIssue rejects the rest);
    // name the raw pair rather than inventing a strategy.
    return `clean context (${mode}; ${reason})`;
}
//# sourceMappingURL=round-guidance.js.map