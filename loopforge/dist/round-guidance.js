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
import { LOOP_MEMORY_CROSS_ROUND_GUIDANCE, NEXT_CONTEXT_DECISION_GUIDANCE, } from "./submission-guidance.js";
export const ROUND_BOUNDARY_PRINCIPLE = "A round is a reviewable work slice; leave a coherent result, checkable.";
export const ROUND_BOUNDARY_SIZING = "Keep coupled changes/checks together. Submit at a stable boundary when remaining work is separable.";
/** Work-logic guidance delivered with the MCP server instructions. It expands
 *  the compact prompt boundary rules without increasing the protected L2/L1/L0
 *  prompt surface or introducing a progress ledger. */
export const ROUND_WORK_LOGIC = "At the start, you may sketch a simple, adjustable plan from the requirements and known " +
    "dependencies. Do not try to enumerate every stage in advance; revise the plan as new " +
    "information appears. Advance one semantically coherent stage or natural sub-slice per round, " +
    "merging tightly coupled work. Submit when the current result is stable enough to support " +
    "follow-on work, even if the overall task or some tests remain incomplete. Tests validate " +
    "changes; they do not alone set the round boundary. The first submission need not wait for " +
    "every requirement.";
export const ROUND_BOUNDARY_SUBMISSION = "should_continue=false for success or blocked; partial/failed continue. " +
    "next_context picks context; the gate retries illegal stops; maxRounds stops.";
export const ROUND_BOUNDARY_NON_BOUNDARIES = "Time, redelivery, checkpoints, restores, dreams and resume do not end a round.";
/** The Agent decides whether a blocker needs external input. LoopForge only
 *  exposes the durable collaboration route; it never parses or opens one. */
export const OPERATOR_ASSISTANCE_GUIDANCE = "If externally blocked, call loopforge_operator_assist before declaring blocked; " +
    "you decide.";
/** The ONE routing instruction for a lost invocation. The L1/L0 self check
 *  (`renderInvocationLostCheck`) and the server-density continuity rules
 *  (`CONTEXT_CONTINUITY_RULES`) both use it, so the route cannot drift between
 *  the prompt and the server instructions. Only the server rules explain what
 *  LoopForge then does; the per-round check stays one line. */
export const ROUND_BOUNDARY_INVOCATION_LOST = "call loopforge_resume(loopId, invocationLost: true)";
/** The ONE routing rule for a host-compressed transcript. Compression is not a
 *  context boundary and not a lost invocation: LoopForge cannot observe it,
 *  and the held prompt it may have removed is re-delivered unchanged by a
 *  plain resume. The server-density continuity rules and the
 *  `loopforge_resume` tool description share this sentence — the two channels
 *  that outlive a compressed transcript. It is never rendered in a prompt. */
export const COMPRESSED_PROMPT_ROUTING = "A compressed transcript is still the same invocation, but the held " +
    "prompt — Loop Memory and constraints included — may be gone from it: " +
    "loopforge_resume(loopId) re-delivers it with the same handle and adds no " +
    "round, attempt or boundary.";
/** The per-prompt self check rendered in a continuing invocation (L1/L0).
 *  A stateless host that starts a new conversation must declare the loss;
 *  this prompt is the only place it can notice. The check names a NEW
 *  conversation: a compressed one is the same invocation and follows
 *  `COMPRESSED_PROMPT_ROUTING`, never an invocation recovery. */
export function renderInvocationLostCheck(invocationStartRound) {
    // v4.1.7: one clause, merged into the Invocation line. It still names the
    // exact recovery call from the ONE rule constant.
    return `round-${invocationStartRound} prompt not in this conversation? ` +
        `A new conversation without it: ${ROUND_BOUNDARY_INVOCATION_LOST}.`;
}
/** The one rendering of the invocation-duration fact. The prompt header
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
export const CONTEXT_MODE_DESCRIPTION = "Derived from the returned PromptArtifact; read contextReason for the case. " +
    "fresh_invocation starts a new model conversation, not a host runtime; the " +
    "same loopId, session and workspace continue, but prior transcript, tool " +
    "outputs and " +
    "uncommitted reasoning do not carry. Reasons: first_round, agent_requested " +
    "(prior next_context=\"fresh_invocation\"), recovery_redo, " +
    "rejection_escalation, invocation_recovery. same_invocation " +
    "(agent_continuation) follows committed next_context=\"same_invocation\" " +
    "into the next round. same_round_retry (enforcement_retry) is selected by " +
    "the held attempt, not by matching rejected check ids. " +
    "The boundary selects prompt density (L2/L1/L0), never vice versa. LoopForge " +
    "reads no token counts, compression events, provider summaries or cache " +
    "state, and manages no provider prompt/KV caches or implicit model habits.";
/** The host execution contract. It names the three context strategies:
 *  clean context, in-context continuation and in-context repair. */
export const CONTEXT_CONTINUITY_RULES = "A fresh invocation is a context boundary, not a new loop or round: the " +
    "current modified workspace continues. It may be an escalated retry, a " +
    "recovered invocation or the next round. " +
    HOST_INVOCATION_CONTRACT + " " +
    "A continuing round states next_context: \"same_invocation\" continues the " +
    "conversation; \"fresh_invocation\" starts the next round clean. A stopping " +
    "round omits it. Loop Memory and governance carry over; the transcript does " +
    "not. " + LOOP_MEMORY_CROSS_ROUND_GUIDANCE + " " +
    NEXT_CONTEXT_DECISION_GUIDANCE.same + " " +
    NEXT_CONTEXT_DECISION_GUIDANCE.fresh + " " +
    NEXT_CONTEXT_DECISION_GUIDANCE.prepare + " " +
    NEXT_CONTEXT_DECISION_GUIDANCE.compression + " " +
    COMPRESSED_PROMPT_ROUTING + " Before the attempt-based " +
    "clean-context escalation, continue a live " +
    "invocation with the rejection notice and findings. If it is gone, " +
    ROUND_BOUNDARY_INVOCATION_LOST + ": LoopForge recompiles the same logical " +
    "round and attempt as clean-context invocation_recovery; never carry an " +
    "in-context prompt into a new model conversation. At rejection escalation, " +
    "start clean with retry notice, findings, rejected-attempt posture and Loop " +
    "Memory; inspect the current workspace because that posture describes the " +
    "attempt, not the workspace. A retry inside a recovered redo keeps its " +
    "Recovery Brief. A stopped loop is terminal; resume does not reopen it.";
/** Render the runtime guidance.
 *
 *  - `prompt` renders the boundary principle, sizing, submission and
 *    non-boundary rules. Only a fresh-conversation (L2) prompt carries them;
 *    a continuing invocation already holds them.
 *  - `server` renders the same rules plus the host context-continuity
 *    contract. */
export function renderRoundGuidance(density) {
    if (density === "prompt") {
        return [
            ROUND_BOUNDARY_PRINCIPLE,
            ROUND_BOUNDARY_SIZING,
            ROUND_BOUNDARY_SUBMISSION,
            ROUND_BOUNDARY_NON_BOUNDARIES,
            OPERATOR_ASSISTANCE_GUIDANCE,
        ].join("\n");
    }
    return [
        ROUND_BOUNDARY_PRINCIPLE,
        ROUND_BOUNDARY_SIZING,
        ROUND_BOUNDARY_SUBMISSION,
        ROUND_BOUNDARY_NON_BOUNDARIES,
        OPERATOR_ASSISTANCE_GUIDANCE,
        ROUND_WORK_LOGIC,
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
        return "clean context — agent chose fresh (fresh_invocation; " +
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