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
import type { PromptContextMode, PromptContextReason } from "./protocol.js";
export declare const ROUND_BOUNDARY_PRINCIPLE = "A round is a reviewable work slice; leave a coherent result, checkable.";
export declare const ROUND_BOUNDARY_SIZING = "Keep coupled changes/checks together. Submit at a stable boundary when remaining work is separable.";
/** Work-logic guidance delivered with the MCP server instructions. It expands
 *  the compact prompt boundary rules without increasing the protected L2/L1/L0
 *  prompt surface or introducing a progress ledger. */
export declare const ROUND_WORK_LOGIC: string;
export declare const ROUND_BOUNDARY_SUBMISSION: string;
export declare const ROUND_BOUNDARY_NON_BOUNDARIES = "Time, redelivery, checkpoints, restores, dreams and resume do not end a round.";
/** The Agent decides whether a blocker needs external input. LoopForge only
 *  exposes the durable collaboration route; it never parses or opens one. */
export declare const OPERATOR_ASSISTANCE_GUIDANCE: string;
/** The ONE routing instruction for a lost invocation. The L1/L0 self check
 *  (`renderInvocationLostCheck`) and the server-density continuity rules
 *  (`CONTEXT_CONTINUITY_RULES`) both use it, so the route cannot drift between
 *  the prompt and the server instructions. Only the server rules explain what
 *  LoopForge then does; the per-round check stays one line. */
export declare const ROUND_BOUNDARY_INVOCATION_LOST = "call loopforge_resume(loopId, invocationLost: true)";
/** The ONE routing rule for a host-compressed transcript. Compression is not a
 *  context boundary and not a lost invocation: LoopForge cannot observe it,
 *  and the held prompt it may have removed is re-delivered unchanged by a
 *  plain resume. The server-density continuity rules and the
 *  `loopforge_resume` tool description share this sentence — the two channels
 *  that outlive a compressed transcript. It is never rendered in a prompt. */
export declare const COMPRESSED_PROMPT_ROUTING: string;
/** The per-prompt self check rendered in a continuing invocation (L1/L0).
 *  A stateless host that starts a new conversation must declare the loss;
 *  this prompt is the only place it can notice. The check names a NEW
 *  conversation: a compressed one is the same invocation and follows
 *  `COMPRESSED_PROMPT_ROUTING`, never an invocation recovery. */
export declare function renderInvocationLostCheck(invocationStartRound: number): string;
/** The one rendering of the invocation-duration fact. The prompt header
 *  and the state file both call it, so the two surfaces cannot count the same
 *  invocation differently. */
export declare function renderInvocationSpan(round: number, invocationStartRound: number): string;
/** v4.0.7: the ONE host invocation contract. It separates the cleared model
 *  conversation from the warm host runtime and states what LoopForge does not
 *  manage. It is rendered at server density only; the per-round prompt footer
 *  does not repeat it. */
export declare const HOST_INVOCATION_CONTRACT: string;
/** v4.1.1: the ONE tools/list description of PromptContextMode. tools.ts
 *  imports it so the wire description and the runtime prose cannot drift. */
export declare const CONTEXT_MODE_DESCRIPTION: string;
/** Host continuity and recovery routing. The next tool's input schema already
 *  delivers the full memory_patch and next_context decision guidance. Repeating
 *  it here can push recovery instructions beyond the client's display limit. */
export declare const CONTEXT_CONTINUITY_RULES: string;
export type GuidanceDensity = "prompt" | "server";
/** Render the runtime guidance.
 *
 *  - `prompt` renders the boundary principle, sizing, submission and
 *    non-boundary rules. Only a fresh-conversation (L2) prompt carries them;
 *    a continuing invocation already holds them.
 *  - `server` renders the same rules plus the host context-continuity
 *    contract. */
export declare function renderRoundGuidance(density: GuidanceDensity): string;
/** Human-readable strategy label for one context boundary. JSON/artifacts keep
 *  the enum values; every human surface uses this ONE mapping.
 *
 *  `recoveryBoundary` means a committed rollback directive governs this
 *  compile. A repeated rejection can escalate a retried redo; the label must
 *  keep the recovery-lesson fact instead of dropping it. `attempt` tells an
 *  invocation recovery of a held retry (attempt > 1, retry lessons exist)
 *  from the recovery of a lost same_invocation prompt (attempt 1, none). */
export declare function formatContextBoundaryLabel(mode: PromptContextMode, reason: PromptContextReason, options?: {
    recoveryBoundary?: boolean;
    attempt?: number;
}): string;
//# sourceMappingURL=round-guidance.d.ts.map