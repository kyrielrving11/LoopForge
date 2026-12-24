/** LoopForge MCP — Tool definitions and handlers.
 *
 * 10 tools: start, next, dream, status, stop, pause, resume, replay,
 *           checkpoint, operator_assist.
 * status is the unified inspection tool (view=session|loop|all|audit|explain).
 * Each handler receives SessionManager + parsed input, returns the output object.
 */
import { SessionClosedError } from "./session.js";
import { InvocationInputError, MANUAL_STOP_REASON, StartCriteriaError, } from "./round-lifecycle.js";
import { OperationInterruptedError } from "../operation.js";
import { heldPromptSnapshot } from "./submission-handle.js";
import { NEXT_CONTEXTS, PROMPT_CONTEXT_MODES, PROMPT_CONTEXT_REASONS, } from "../protocol.js";
import { ProjectionCoverageError } from "../prompt-coverage.js";
import { GovernanceWriteError, LegacyHistoryError, LegacyStoreError, LoopExistsError, OperatorAcceptanceConflictError, StartFailureError, StorageCorruptionError, } from "../errors.js";
import { isRecord } from "../token-utils.js";
import { isOperatorAssistanceRequestId } from "../operator-assistance.js";
import { getPolicy, validateLoopId } from "../policy.js";
import { deriveEvidenceCapability } from "../evidence-provider.js";
import { CORE_SELF_EVALUATION_FIELDS, DREAM_DELIVERY_GUIDANCE, DREAM_TOOL_DESCRIPTION, NEXT_ACTIONS, claimsSchemaHint, fieldGuideDescription, memoryPatchSchemaHint, } from "../submission-guidance.js";
import { LOST_HANDLE_ROUTING } from "../recovery-guidance.js";
import { COMPRESSED_PROMPT_ROUTING, CONTEXT_MODE_DESCRIPTION, OPERATOR_ASSISTANCE_GUIDANCE, ROUND_BOUNDARY_INVOCATION_LOST, } from "../round-guidance.js";
import { SessionLeaseConflictError } from "../storage.js";
import { ReplayWindowError } from "../replay.js";
import { HISTORY_FILTER_SCHEMA, HistoryFilterError, parseHistoryFilter } from "../history-query.js";
import { summarizeSubmissionReceipt } from "../submission-receipt.js";
// ═══════════════════════════════════════════════════════════════════════════
// Tool schemas (MCP JSON Schema format)
// ═══════════════════════════════════════════════════════════════════════════
/** v4.0.0: the ONE held-round anchor. The object is closed so a client cannot
 *  smuggle separate anchor fields alongside it. */
const SUBMISSION_HANDLE_SCHEMA = {
    type: "object",
    description: "The submissionHandle object returned with the held prompt. Copy it " +
        "verbatim; never edit, reconstruct, or derive it. A stale handle never " +
        "submits work. " + LOST_HANDLE_ROUTING,
    properties: {
        sessionId: {
            type: "string",
            description: "The owning session identity.",
        },
        roundId: {
            type: "string",
            description: "The stable logical round identity.",
        },
        transactionId: {
            type: "string",
            description: "The exact held transaction attempt.",
        },
    },
    required: ["sessionId", "roundId", "transactionId"],
    additionalProperties: false,
};
/** v4.1.7: the handle shape without the full lost-handle route. The route
 *  lives once, in the `loopforge_next` input and the server instructions. */
const SUBMISSION_HANDLE_SCHEMA_COMPACT = {
    ...SUBMISSION_HANDLE_SCHEMA,
    description: "The submissionHandle returned with the held prompt. Copy it verbatim; " +
        "never edit or reconstruct it. A stale handle never submits work.",
};
/** Output form: absent/null on terminal or non-held results, exact shape when
 *  present. */
const SUBMISSION_HANDLE_OUTPUT_SCHEMA = {
    type: ["object", "null"],
    description: "Current handle; copy unchanged. Resume paused/stalled sessions; use " +
        "status to recover a lost handle and resume for a lost prompt.",
    properties: {
        sessionId: { type: "string" },
        roundId: { type: "string" },
        transactionId: { type: "string" },
    },
    required: ["sessionId", "roundId", "transactionId"],
    additionalProperties: false,
};
/** The closed argument set for `loopforge_start`.
 *
 *  The handler's unknown-argument guard reads this list; `schema-sync.test`
 *  asserts that the advertised tool schema exposes exactly the same keys. A
 *  field removed from the protocol (for example `domain` in 4.0.1) must not
 *  survive in only one of them: the schema says what clients may send, and
 *  the guard makes a stale caller fail loudly instead of silently dropping
 *  the field. */
export const START_INPUT_KEYS = [
    "task",
    "loopId",
    "maxRounds",
    "constraints",
    "criteria",
    "criterionBindings",
];
const historyFilterSchema = {
    ...HISTORY_FILTER_SCHEMA,
    description: "Replay or explain. Match all keys exactly in one committed record before paging.",
};
const TOOL_BASE_SCHEMAS = [
    {
        name: "loopforge_start",
        description: "Start a new LoopForge loop for a NEW objective. Compiles the first-round prompt from the task description and returns it. Use loopforge_status/loopforge_resume instead for an objective that already has a loopId.",
        inputSchema: {
            type: "object",
            properties: {
                task: {
                    type: "string",
                    description: "The task to accomplish across the loop. Be specific and actionable.",
                },
                loopId: {
                    type: "string",
                    description: "Optional durable loop ID. Generated when omitted and returned " +
                        "with the first prompt. Keep it: loopforge_resume and every " +
                        "loopforge_status view use loopId after a restart, and a live " +
                        "session can re-anchor a lost handle with loopId.",
                },
                maxRounds: {
                    type: "integer",
                    minimum: 1,
                    description: "Maximum rounds before auto-stop. Default: 200 from policy.",
                },
                constraints: {
                    type: "array",
                    items: { type: "string" },
                    description: "Hard constraints to enforce across all rounds.",
                },
                criteria: {
                    type: "array",
                    items: { type: "string" },
                    description: "Initial success criteria — the operator's acceptance surface. Phrase " +
                        "each as an observable outcome; implementation detail belongs in " +
                        "the task text. Each becomes a stable cr-XXXXXXXX anchor " +
                        "rendered in every prompt and usable by criterionBindings. Omit to " +
                        "keep the default criterion.",
                },
                criterionBindings: {
                    type: "array",
                    maxItems: 24,
                    items: {
                        type: "object",
                        properties: {
                            criterion: {
                                type: "string",
                                description: "One of the success criteria (normalized-exact match). The " +
                                    "binding is rendered beside it as verify_with metadata; it " +
                                    "never labels the criterion.",
                            },
                            verifyWith: {
                                type: "array",
                                items: { type: "string" },
                                description: "Configured, enabled, after-capable command ids that check " +
                                    "this criterion.",
                            },
                        },
                        required: ["criterion", "verifyWith"],
                        additionalProperties: false,
                    },
                    description: "Operator-declared criterion→command metadata, rendered beside " +
                        "the criterion. LoopForge does not label criteria, reject or " +
                        "terminate on these bindings, and never derives the stop reason " +
                        "from them; strictness comes only from a bound command's " +
                        "`required: true` flag. Unbound criteria stay Agent claims.",
                },
            },
            required: ["task"],
        },
    },
    {
        name: "loopforge_next",
        description: NEXT_ACTIONS + " Returns the next prompt or null with stopReason/stopDetail " +
            "when the loop ends. Rejection retries the same round with a new handle. " +
            "If the invocation for same_invocation or same_round_retry is gone, " +
            ROUND_BOUNDARY_INVOCATION_LOST + " instead.",
        inputSchema: {
            type: "object",
            properties: {
                submissionHandle: SUBMISSION_HANDLE_SCHEMA,
                output: {
                    type: "string",
                    description: "Optional; not used as the report. Use evaluation.output_summary instead of duplicating output.",
                },
                currentUserInstruction: {
                    type: "string",
                    description: "The host's current user instruction for this invocation, " +
                        "preserved verbatim as an unverified relay, trimmed for display. It never rewrites session.task, the Objective, Success Criteria " +
                        "or hard constraints. With evaluation/recovery " +
                        "it is carried into the retry/redo/next prompt compiled after the " +
                        "submission; with only the handle it recompiles the held prompt " +
                        "without submitting or advancing the round.",
                },
                recovery: {
                    type: "object",
                    description: "Agent-initiated recovery. Abandon the current branch and " +
                        "restore a visible workspace checkpoint (the held before-image, a " +
                        "mid-round savepoint, or a committed round's before-image). " +
                        "Mutually exclusive with evaluation. LoopForge records the directive, " +
                        "executes the restore, verifies the full Git boundary, then issues " +
                        "the redo prompt. It never chooses a target or judges the reason.",
                    properties: {
                        target_checkpoint_id: {
                            type: "string",
                            pattern: "^ck-[a-f0-9]{24}$",
                            description: "Checkpoint id (ck-<24 hex>) from the held prompt, a loopforge_checkpoint result, or a committed round's before-image.",
                        },
                        reason: {
                            type: "string",
                            minLength: 1,
                            maxLength: 500,
                            description: "The Agent's reason for abandoning the branch. Recorded verbatim; never judged.",
                        },
                        memory_patch: {
                            // The advertised schema replaces this with the shared
                            // memoryPatchSchemaHint(recovery). The dispatch schema stubs
                            // recovery entirely; the runtime owns the upsert-only rule.
                            type: "object",
                            additionalProperties: true,
                        },
                    },
                    required: ["target_checkpoint_id", "reason", "memory_patch"],
                    additionalProperties: false,
                },
                evaluation: {
                    type: "object",
                    description: "Structured round report. Omit for recovery or instruction-only recompilation. No embedded evaluation blocks.",
                    required: ["outcome", "should_continue", "memory_patch"],
                    properties: {
                        outcome: {
                            type: "string",
                            enum: ["success", "partial", "failed", "blocked"],
                            description: fieldGuideDescription("outcome"),
                        },
                        output_summary: {
                            type: "string",
                            description: fieldGuideDescription("output_summary"),
                        },
                        should_continue: {
                            type: "boolean",
                            description: fieldGuideDescription("should_continue"),
                        },
                        discovered_constraints: {
                            type: "array",
                            items: { type: "string" },
                            description: fieldGuideDescription("discovered_constraints"),
                        },
                        // The advertised schema replaces this with the shared
                        // claimsSchemaHint(); dispatch never descends into the evaluation
                        // payload.
                        claims: {
                            type: "array",
                            description: fieldGuideDescription("claims"),
                        },
                        retracted_constraints: {
                            type: "array",
                            items: { type: "string" },
                            description: fieldGuideDescription("retracted_constraints"),
                        },
                        worker_results: {
                            type: "array",
                            description: fieldGuideDescription("worker_results"),
                            items: {
                                type: "object",
                                properties: {
                                    agentId: { type: "string" },
                                    subTask: { type: "string" },
                                    resultSummary: { type: "string" },
                                    outcome: {
                                        type: "string",
                                        enum: ["success", "partial", "failed"],
                                    },
                                },
                                required: ["agentId", "subTask", "resultSummary", "outcome"],
                            },
                        },
                        objective_refinement: {
                            type: "string",
                            maxLength: 1000,
                            description: fieldGuideDescription("objective_refinement"),
                        },
                        blocker: {
                            type: "string",
                            maxLength: 500,
                            description: fieldGuideDescription("blocker"),
                        },
                        // v4.1.2: the ONE cognitive channel, required every round. The
                        // advertised schema replaces this base with the shared
                        // memoryPatchSchemaHint(); the dispatch schema stubs evaluation,
                        // so every inner defect reaches the runtime's retryable
                        // evaluation_invalid envelope.
                        memory_patch: {
                            type: "object",
                            description: fieldGuideDescription("memory_patch"),
                        },
                        next_context: {
                            type: "string",
                            enum: [...NEXT_CONTEXTS],
                            description: fieldGuideDescription("next_context"),
                        },
                    },
                },
            },
            required: ["submissionHandle"],
        },
    },
    {
        name: "loopforge_dream",
        description: DREAM_TOOL_DESCRIPTION,
        inputSchema: {
            type: "object",
            properties: {
                submissionHandle: SUBMISSION_HANDLE_SCHEMA_COMPACT,
                memory_patch: {
                    // The advertised schema replaces this with the shared
                    // memoryPatchSchemaHint("dream"); the dispatch schema stubs it so
                    // the runtime owns the dream shape/limits.
                    type: "object",
                    description: fieldGuideDescription("memory_patch"),
                },
                // v4.1.7: response-shape choice only. The dispatch schema owns the
                // enum; the runtime applies the same values.
                delivery: {
                    type: "string",
                    enum: ["full", "effect"],
                    description: DREAM_DELIVERY_GUIDANCE,
                },
            },
            required: ["submissionHandle", "memory_patch"],
            additionalProperties: false,
        },
    },
    {
        name: "loopforge_checkpoint",
        description: "Create an explicit mid-round workspace checkpoint (savepoint). " +
            "The call itself is the Agent's decision that this state is worth " +
            "restoring to. It creates no round, no commit and no progress; the " +
            "checkpoint becomes a visible recovery target only through the held " +
            "transaction's ref list. Requires the same submissionHandle as " +
            "loopforge_next; the handle is unchanged after a successful checkpoint.",
        inputSchema: {
            type: "object",
            properties: {
                submissionHandle: SUBMISSION_HANDLE_SCHEMA_COMPACT,
            },
            required: ["submissionHandle"],
            additionalProperties: false,
        },
    },
    {
        name: "loopforge_status",
        description: "Read-only inspection. With loopId use current for held work and observation refs, " +
            "inputs for originals and exact revisions, memory for a directory and exact versions, " +
            "history for committed rounds only. These four return items and snapshotRef. Repeat selectors with nextCursor as cursor. view=session (default): live session status, " +
            "round identity, the current held submissionHandle when one exists, " +
            "the latest committed receipt and policy metrics. It never returns " +
            "the held prompt; a paused or stalled session must resume before " +
            "submitting. view=loop: committed round counts, workspace-observation " +
            "distribution and policy metrics. view=all: " +
            "summary of every persisted loop. view=audit: end-of-loop record " +
            "integrity audit with the observed facts listed. view=explain: " +
            "per-round facts including evaluation and dream patch text (round=N). " +
            "view=handle: only the " +
            "identity, status and current submissionHandle (or the recovery route) " +
            "for an agent that lost the handle; it computes no metrics, receipts, " +
            "history narrative or workspace observation.",
        inputSchema: {
            type: "object",
            properties: {
                sessionId: {
                    type: "string",
                    description: "Live session ID returned by loopforge_start or loopforge_resume. " +
                        "Resolvable only in the current process; after a restart use loopId. " +
                        "view=session returns the current held submissionHandle.",
                },
                loopId: {
                    type: "string",
                    description: "Durable loop ID. Required for views loop/audit/explain; also " +
                        "accepted for view=session, which resolves it to the live session " +
                        "and returns its current held submissionHandle.",
                },
                view: {
                    type: "string",
                    enum: ["session", "loop", "all", "audit", "explain", "handle", "current", "inputs", "memory", "history"],
                    description: "Which view to return. Defaults to session. handle is the minimal re-anchor for an agent that still holds the prompt but lost the submissionHandle. explain is the read-only per-round \"why\" view over committed facts.",
                },
                round: {
                    type: "number",
                    description: "Explain one round. Omit for all matches, which can be large. Use replay for pages. Objective and terminal state stay loop-wide.",
                },
                select: { type: "string", enum: ["active", "read"] },
                refs: { type: "array", items: { type: "string" }, description: "Exact localRef values for inputs select=read, or visible report, transaction and observation refs for history." },
                memoryId: { type: "string", description: "One exact current ID. Add versionRef for a historical position." },
                memoryIds: { type: "array", items: { type: "string" }, description: "Read in request order." },
                section: { type: "string", enum: ["directory", "all", "revisions", "links", "changes", "matches"],
                    description: "Memory defaults to directory. all includes bodies. Use memoryId for revisions, watchId for pending changes, or sourceRef + on for local input changes." },
                versionRef: { type: "string" }, textRef: { type: "string" },
                literal: { type: "string" }, idPrefix: { type: "string" },
                watchId: { type: "string" }, sourceRef: { type: "string" }, objectRef: { type: "string" },
                on: { type: "string", enum: ["revision", "addition"] },
                pageSize: { type: "integer", minimum: 1, description: "Maximum rows per source page." },
                cursor: { type: "string", description: "Repeat the same query with nextCursor. Join fragment.json in order through final, then parse as JSON." },
                filter: historyFilterSchema,
            },
            required: [],
        },
    },
    {
        name: "loopforge_stop",
        description: "Manually stop a loop session and return its final committed facts. The " +
            "returned `success` is tool-call success, not a task-success verdict.",
        inputSchema: {
            type: "object",
            properties: {
                sessionId: {
                    type: "string",
                    description: "Session ID to stop.",
                },
            },
            required: ["sessionId"],
        },
    },
    {
        name: "loopforge_pause",
        description: "Pause a running loop session: it immediately stops accepting submissions (an in-flight advance may still finish) and its state is persisted to vault. Paused loops can be resumed with loopforge_resume. Use this to interrupt a long-running loop without losing progress.",
        inputSchema: {
            type: "object",
            properties: {
                sessionId: {
                    type: "string",
                    description: "Session ID to pause.",
                },
                submissionHandle: {
                    ...SUBMISSION_HANDLE_SCHEMA_COMPACT,
                    description: "Optional failed-delivery guard. Pause only this live, idle held transaction. Omit for an explicit interrupt.",
                },
            },
            required: ["sessionId"],
        },
    },
    {
        name: "loopforge_replay",
        description: "Replay committed rounds as an auditable timeline. Pass sessionId for a " +
            "live session, or loopId to replay straight from the vault (works after " +
            "a process restart). Returns the last 10 committed rounds by default; " +
            "pass start/end for an explicit window (at most 50 rounds). An exact filter searches the whole branch before paging. Read-only: " +
            "context boundary, next_context, report, retractions, blocker, machine " +
            "observations and explicit memory IDs (including dreams and display targets). An upsert " +
            "need not change text. For patch text use loopforge_status(loopId, " +
            "view=explain, round=N).",
        inputSchema: {
            type: "object",
            properties: {
                sessionId: {
                    type: "string",
                    description: "Session ID to replay (live sessions).",
                },
                loopId: {
                    type: "string",
                    description: "Loop ID to replay from the vault — works without a " +
                        "live session, e.g. after a restart.",
                },
                filter: historyFilterSchema,
                start: {
                    type: "integer",
                    minimum: 1,
                    description: "First round of the explicit window (inclusive).",
                },
                end: {
                    type: "integer",
                    minimum: 1,
                    description: "Last round of the explicit window (inclusive).",
                },
            },
            // v3.3.1: either identifier resolves the timeline; sessionId wins when
            // both are given (it also disambiguates re-used loopIds).
            required: [],
        },
    },
    {
        name: "loopforge_resume",
        description: "Resume a loop from vault state. Requires the durable loopId returned by " +
            "loopforge_start (not sessionId). Use this when the held prompt was lost " +
            "or compressed out of context, no live session exists, or the session " +
            "is paused/stalled; if only the submissionHandle was lost while the " +
            "prompt is still in context, prefer loopforge_status. Returns the held " +
            "prompt and its current submissionHandle, or a newly compiled prompt " +
            "when none is held. " + COMPRESSED_PROMPT_ROUTING + " A " +
            "terminal loop returns no prompt, the committed stopReason when one was " +
            "committed, and/or sessionStatus (paused/stopped/stalled); a stopped " +
            "loop without a committed stop round reports sessionStatus only. " +
            "Pass invocationLost=true when the model invocation that " +
            "received the held prompt no longer exists; LoopForge recompiles the " +
            "SAME logical round and attempt (or the next round whose invocation " +
            "disappeared) as a cold-context invocation_recovery prompt. " +
            "currentUserInstruction carries the host's current instruction into " +
            "that recompile or redelivery.",
        inputSchema: {
            type: "object",
            properties: {
                loopId: {
                    type: "string",
                    description: "Loop ID to resume. Must have a saved session_state entry from a previous start/run.",
                },
                invocationLost: {
                    type: "boolean",
                    description: "Set true when the model invocation that received the " +
                        "held prompt is gone. A held same_round_retry or same_invocation " +
                        "prompt is recompiled as fresh_invocation / invocation_recovery " +
                        "for the SAME round and attempt (L2, with Machine Evidence, Loop " +
                        "Memory and the retry/recovery facts). A prompt compiled during " +
                        "resume for a committed-but-undelivered round is also invocation " +
                        "recovery. On an already clean-context prompt this is an " +
                        "idempotent no-op. A compressed transcript is not a lost " +
                        "invocation: omit this flag.",
                },
                currentUserInstruction: {
                    type: "string",
                    description: "The host's current user instruction, trimmed and " +
                        "non-empty. It is invocation input only; it never rewrites " +
                        "session.task, the Objective, criteria or constraints. An " +
                        "instruction identical (trimmed, case-sensitive) to " +
                        "the held prompt's is idempotent; a different one recompiles the " +
                        "same round/attempt with a new handle.",
                },
            },
            required: ["loopId"],
        },
    },
    {
        name: "loopforge_operator_assist",
        description: "Durable operator assistance for the current held round. " +
            OPERATOR_ASSISTANCE_GUIDANCE + " A request records the question, pauses " +
            "the held round, and returns a requestId. Ask that question in conversation, then " +
            "deliver the operator's ACTUAL answer with operation=\"respond\"; respond " +
            "recompiles the SAME round/attempt and returns a new submissionHandle. " +
            "It grants no permission, executes nothing, and the answer is " +
            "operator-provided guidance (relayed by you; not machine-verified), never " +
            "Machine Evidence. Question and answer are stored verbatim in the loop " +
            "Vault and the derived state file; do not include secrets.",
        inputSchema: {
            type: "object",
            properties: {
                operation: {
                    type: "string",
                    enum: ["request", "respond"],
                    description: "request opens a durable question; respond delivers the operator's answer.",
                },
                submissionHandle: SUBMISSION_HANDLE_SCHEMA_COMPACT,
                question: {
                    type: "string",
                    maxLength: 1000,
                    description: "request only. One specific question the operator can answer.",
                },
                blocker: {
                    type: "string",
                    maxLength: 1000,
                    description: "request only. The concrete blocking fact, as you observed it.",
                },
                context: {
                    type: "string",
                    maxLength: 2000,
                    description: "request only. Optional context for this problem.",
                },
                attempted: {
                    type: "array",
                    maxItems: 20,
                    description: "request only. What you already tried.",
                    items: { type: "string", maxLength: 300 },
                },
                requestId: {
                    type: "string",
                    description: "respond only. The requestId returned by operation=\"request\".",
                },
                response: {
                    type: "string",
                    maxLength: 8000,
                    description: "respond only. The operator's actual answer, relayed verbatim.",
                },
            },
            oneOf: [
                {
                    properties: {
                        operation: { const: "request" },
                    },
                    required: ["operation", "submissionHandle", "question", "blocker"],
                    not: {
                        anyOf: [
                            { required: ["requestId"] },
                            { required: ["response"] },
                        ],
                    },
                },
                {
                    properties: {
                        operation: { const: "respond" },
                    },
                    required: ["operation", "submissionHandle", "requestId", "response"],
                    not: {
                        anyOf: [
                            { required: ["question"] },
                            { required: ["blocker"] },
                            { required: ["context"] },
                            { required: ["attempted"] },
                        ],
                    },
                },
            ],
            required: ["operation", "submissionHandle"],
        },
    },
];
function advanceOutputSchema(contextModeDescription) {
    return {
        type: "object",
        properties: {
            ok: { type: "boolean" },
            error: { type: "object", additionalProperties: true },
            details: { type: "object", additionalProperties: true },
            sessionId: { type: "string" },
            loopId: {
                type: "string",
                description: "Durable loop id returned with held prompts; resume after restart.",
            },
            round: { type: "number" },
            submissionHandle: SUBMISSION_HANDLE_OUTPUT_SCHEMA,
            prompt: { type: ["string", "null"] },
            incoming: { type: "object", properties: {
                    status: { enum: ["stored", "duplicate", "not_received", "unknown"] },
                    localRef: { type: "string" },
                }, required: ["status"] },
            inputDelivery: { enum: ["prepared", "none"] },
            stopReason: {
                type: ["string", "null"],
                enum: [
                    "completed", "blocked", "cancelled", "max_rounds",
                    "stalled", "paused", null,
                ],
                description: "Loop terminal reason, distinct from session status, tool error and Agent outcome.",
            },
            sessionStatus: {
                enum: ["running", "stopped", "paused", "stalled"],
                description: "Live session state when no committed loop terminal reason applies.",
            },
            stopDetail: { type: ["string", "null"], description: "Facts grouped as Agent report, LoopForge decision and machine evidence; no prescribed action." },
            level: { type: ["string", "null"] },
            contextMode: {
                enum: [...PROMPT_CONTEXT_MODES],
                ...(contextModeDescription ? { description: contextModeDescription } : {}),
            },
            contextReason: {
                // v4.0.5: the ONE runtime whitelist; a new reason cannot drift between
                // the protocol, the decoder and this output schema.
                enum: [...PROMPT_CONTEXT_REASONS],
            },
            checkpoints: {
                type: ["array", "null"],
                items: {
                    type: "object",
                    properties: {
                        checkpointId: { type: "string" },
                        role: { enum: ["before", "mid"] },
                        round: { type: "number" },
                    },
                    required: ["checkpointId", "role", "round"],
                    additionalProperties: false,
                },
                description: "Held-round before-image and mid savepoints; pass checkpointId as recovery.target_checkpoint_id.",
            },
            beforeCheckpointError: {
                type: ["object", "null"],
                additionalProperties: true,
                description: "Explicit machine fact when the automatic before-image could not be captured.",
            },
            enforcementAction: { enum: ["accept", "reject", "recovery"] },
            enforcementReason: { type: ["string", "null"] },
            recovery: {
                type: ["object", "null"],
                additionalProperties: true,
                description: "Committed rollback directive and verified restore facts.",
            },
            discardedDreams: {
                type: "number",
                description: "Dreams abandoned by this recovery; upsert-only recovery patches cannot carry them forward.",
            },
            submission_receipt: {
                type: ["object", "null"],
                additionalProperties: true,
                description: "Summary of submission effects not shown in the next prompt: disposition, " +
                    "stop reason, reports not simply saved, and derived-state changes. Keys " +
                    "appear only when applicable; reports remain claims. Machine evidence is " +
                    "in the prompt; status exposes the full receipt as last_submission.",
            },
            warnings: { type: "array", items: { type: "string" } },
        },
        additionalProperties: true,
    };
}
const ADVANCE_OUTPUT_SCHEMA = advanceOutputSchema(CONTEXT_MODE_DESCRIPTION);
const ADVANCE_OUTPUT_SCHEMA_COMPACT = advanceOutputSchema();
/** Declared structured-output contracts for every tool. The MCP server
 *  validates each handler's output against these before returning it —
 *  a mismatch is a contract bug, surfaced as a JSON-RPC error instead of
 *  silently shipping an output that violates the declared schema. */
const CHECKPOINT_OUTPUT_SCHEMA = {
    type: "object",
    properties: {
        ok: { type: "boolean" },
        error: { type: "object", additionalProperties: true },
        sessionId: { type: "string" },
        submissionHandle: SUBMISSION_HANDLE_SCHEMA,
        checkpointId: { type: "string" },
        round: { type: "number" },
        role: { const: "mid" },
        redoRound: { type: "number" },
        createdAt: { type: "number" },
        head: { type: ["string", "null"] },
        fileCount: { type: "number" },
        contentCount: { type: "number" },
        contentHash: { type: "string" },
    },
    additionalProperties: true,
};
const PENDING_OPERATOR_REQUEST_OUTPUT_SCHEMA = {
    type: ["object", "null"],
    properties: {
        requestId: { type: "string" },
        round: { type: "integer", minimum: 0 },
        attempt: { type: "integer", minimum: 0 },
        question: { type: ["string", "null"] },
        blocker: { type: ["string", "null"] },
        status: {
            enum: ["awaiting_operator", "answered_prompt_pending", "unavailable"],
        },
        detail: { type: "string" },
    },
    required: ["requestId", "round", "attempt", "question", "blocker", "status"],
    additionalProperties: false,
};
const OPERATOR_ASSISTANCE_FACT_OUTPUT_SCHEMA = {
    type: "object",
    properties: {
        requestId: { type: "string" },
        round: { type: "integer", minimum: 1 },
        requestedAttempt: { type: "integer", minimum: 1 },
        requestedAt: { type: "string" },
        question: { type: "string" },
        blocker: { type: "string" },
        context: { type: ["string", "null"] },
        attempted: { type: "array", items: { type: "string" } },
        response: { type: "string" },
        respondedAt: { type: "string" },
    },
    required: [
        "requestId", "round", "requestedAttempt", "requestedAt", "question",
        "blocker", "context", "attempted", "response", "respondedAt",
    ],
    additionalProperties: false,
};
const OPERATOR_ASSISTANCE_DIAGNOSTIC_OUTPUT_SCHEMA = {
    type: "object",
    properties: {
        requestId: { type: "string" },
        status: { const: "unavailable" },
        detail: { type: "string" },
    },
    required: ["requestId", "status", "detail"],
    additionalProperties: false,
};
/** v4.1.4: a dream response never changes the round, so it has no stop
 *  reason or receipt; it reports the dream outcome and, when applied, the
 *  recompiled prompt with a new handle. */
const DREAM_OUTPUT_SCHEMA = {
    type: "object",
    properties: {
        ok: { type: "boolean" },
        error: { type: "object", additionalProperties: true },
        details: { type: "object", additionalProperties: true },
        sessionId: { type: "string" },
        loopId: { type: "string" },
        round: { type: "number" },
        attempt: { type: "number" },
        submissionHandle: SUBMISSION_HANDLE_OUTPUT_SCHEMA,
        stateHash: { type: "string" },
        dream: {
            type: "object",
            additionalProperties: true,
            properties: {
                applied: { type: "boolean" },
                reason: { type: "string" },
                memory: { type: ["object", "null"], additionalProperties: true },
                dreams_this_round: { type: "number" },
                delivery: { enum: ["full", "effect"] },
                delivery_fallback: {
                    enum: [
                        "held_prompt_changed",
                        "action_surface_changed",
                        "state_file_unavailable",
                        "operator_assistance_reference",
                    ],
                },
                stateHash: { type: "string" },
                attempt: { type: "number" },
            },
            required: ["applied", "reason", "memory", "dreams_this_round"],
        },
        prompt: { type: ["string", "null"] },
        level: { type: ["string", "null"] },
        contextMode: { enum: [...PROMPT_CONTEXT_MODES] },
        contextReason: { enum: [...PROMPT_CONTEXT_REASONS] },
        warnings: { type: "array", items: { type: "string" } },
    },
    additionalProperties: true,
};
export const TOOL_OUTPUT_SCHEMAS = {
    loopforge_start: ADVANCE_OUTPUT_SCHEMA_COMPACT,
    loopforge_next: ADVANCE_OUTPUT_SCHEMA,
    loopforge_dream: DREAM_OUTPUT_SCHEMA,
    loopforge_resume: ADVANCE_OUTPUT_SCHEMA_COMPACT,
    loopforge_checkpoint: CHECKPOINT_OUTPUT_SCHEMA,
    loopforge_operator_assist: {
        type: "object",
        properties: {
            ok: { type: "boolean" },
            error: { type: "object", additionalProperties: true },
            sessionId: { type: "string" },
            loopId: { type: "string" },
            round: { type: "number" },
            attempt: { type: "number" },
            requestId: { type: "string" },
            sessionStatus: { type: "string" },
            pauseReason: {
                type: ["string", "null"],
                enum: ["manual", "operator_assistance", null],
            },
            submissionHandle: SUBMISSION_HANDLE_OUTPUT_SCHEMA,
            pendingOperatorRequest: PENDING_OPERATOR_REQUEST_OUTPUT_SCHEMA,
            operatorAssistance: {
                type: ["array", "object", "null"],
                items: OPERATOR_ASSISTANCE_FACT_OUTPUT_SCHEMA,
                additionalProperties: true,
            },
            operatorAssistanceDiagnostics: {
                type: "array",
                items: OPERATOR_ASSISTANCE_DIAGNOSTIC_OUTPUT_SCHEMA,
            },
            prompt: { type: ["string", "null"] },
            instruction: { type: "string" },
            stopDetail: { type: "string" },
        },
        additionalProperties: true,
    },
    loopforge_status: {
        type: "object",
        properties: {
            view: { type: "string" }, viewRef: { type: "string" },
            heldId: { type: ["string", "null"] },
            inputs: { type: "array", items: { type: "object", additionalProperties: true } },
            linkedVersions: { type: "array", items: { type: "object", additionalProperties: true } },
            ok: { type: "boolean" },
            error: { type: "object", additionalProperties: true },
            sessionId: { type: "string" },
            loopId: { type: "string" },
            round: { type: "number" },
            submissionHandle: SUBMISSION_HANDLE_OUTPUT_SCHEMA,
            checkpoints: { type: ["array", "null"], items: { type: "object", additionalProperties: true } },
            beforeCheckpointError: { type: ["object", "null"], additionalProperties: true },
            maxRounds: { type: "number" },
            status: { enum: ["running", "stopped", "stalled", "paused"] },
            pauseReason: {
                type: ["string", "null"],
                enum: ["manual", "operator_assistance", null],
            },
            pendingOperatorRequest: PENDING_OPERATOR_REQUEST_OUTPUT_SCHEMA,
            operatorAssistance: {
                type: ["array", "object", "null"],
                items: OPERATOR_ASSISTANCE_FACT_OUTPUT_SCHEMA,
                additionalProperties: true,
            },
            operatorAssistanceDiagnostics: {
                type: "array",
                items: OPERATOR_ASSISTANCE_DIAGNOSTIC_OUTPUT_SCHEMA,
            },
            // v4.0.4: a stopped loop's committed terminal facts are readable from
            // view=session without calling resume.
            loopStopReason: {
                type: ["string", "null"],
                enum: [
                    "completed", "blocked", "cancelled", "max_rounds",
                    "stalled", "paused", null,
                ],
            },
            agentShouldContinue: { type: ["boolean", "null"] },
            stopDetail: { type: ["string", "null"] },
            evidencePosture: { type: ["object", "null"], additionalProperties: true },
            agentOutcome: { type: ["string", "null"] },
            lease: { type: ["object", "null"], additionalProperties: true },
            metrics: { type: "object", additionalProperties: true },
            last_submission: { type: ["object", "null"], additionalProperties: true },
        },
        additionalProperties: true,
    },
    loopforge_stop: {
        type: "object",
        properties: {
            ok: { type: "boolean" },
            error: { type: "object", additionalProperties: true },
            success: { type: "boolean", description: "Tool-call success, not a task-success verdict." },
            sessionId: { type: "string" },
            loopId: { type: "string" },
            roundCursor: { type: "number", description: "The session's current round cursor." },
            sessionStatus: { const: "stopped" },
            loopStopReason: { const: MANUAL_STOP_REASON, description: "The manual-cancel terminal reason sent to the terminal sink; not a committed round fact." },
        },
        additionalProperties: true,
    },
    loopforge_pause: {
        type: "object",
        properties: {
            ok: { type: "boolean" },
            error: { type: "object", additionalProperties: true },
            sessionId: { type: "string" },
            round: { type: "number" },
            status: { type: "string" },
        },
        additionalProperties: true,
    },
    loopforge_replay: {
        type: "object",
        properties: {
            ok: { type: "boolean" },
            error: { type: "object", additionalProperties: true },
            sessionId: { type: "string" },
            loopId: { type: "string" },
            timeline: { type: "array", items: { type: "object", additionalProperties: true } },
            query: { type: "object", additionalProperties: true,
                description: "Exact filter and matching record counts before paging." },
            rollbacks: { type: "array", items: { type: "object", additionalProperties: true } },
            window: {
                type: "object",
                additionalProperties: true,
                description: "With a filter, totalRounds counts distinct matching round positions " +
                    "across evaluations and rollback directives before paging.",
            },
            legacyRounds: {
                type: "array",
                items: { type: "object", additionalProperties: true },
                description: "Rounds whose persisted envelope version is unsupported. " +
                    "They are NOT history; the list makes the loss visible.",
            },
        },
        additionalProperties: true,
    },
};
function closeObjectSchemas(schema) {
    const result = { ...schema };
    if (result.type === "object") {
        // An explicitly open object stays open (the shared memory hint keeps
        // additionalProperties:true so this walk never closes it).
        if (result.additionalProperties !== true) {
            result.additionalProperties = false;
        }
        if (isRecord(result.properties)) {
            result.properties = Object.fromEntries(Object.entries(result.properties).map(([key, value]) => [
                key,
                isRecord(value) ? closeObjectSchemas(value) : value,
            ]));
        }
    }
    if (result.type === "array" && isRecord(result.items)) {
        result.items = closeObjectSchemas(result.items);
    }
    return result;
}
/** The advertised schema: exactly what `tools/list` publishes to the model.
 *  Core decision fields stay strict so their contract is visible; every other
 *  evaluation field remains description-only (optional reports are normalized,
 *  never rejected by the client), except the two shared structure hints.
 *  `additionalProperties: true` keeps unknown evaluation keys diagnosable by
 *  the runtime instead of turning them into a JSON-RPC argument error. */
function advertisedInputSchema(name, schema) {
    const result = closeObjectSchemas(schema);
    if (name === "loopforge_dream" && isRecord(result.properties)) {
        result.properties.memory_patch = memoryPatchSchemaHint("dream");
        return result;
    }
    if (name !== "loopforge_next" || !isRecord(result.properties))
        return result;
    const evaluation = result.properties.evaluation;
    if (!isRecord(evaluation) || !isRecord(evaluation.properties))
        return result;
    evaluation.properties = Object.fromEntries(Object.entries(evaluation.properties).map(([field, value]) => {
        if (CORE_SELF_EVALUATION_FIELDS.has(field))
            return [field, value];
        if (field === "memory_patch") {
            return [field, memoryPatchSchemaHint("evaluation")];
        }
        if (field === "claims") {
            return [field, claimsSchemaHint()];
        }
        return [field, isRecord(value) && typeof value.description === "string"
                ? { description: value.description }
                : {}];
    }));
    evaluation.additionalProperties = true;
    const recovery = result.properties.recovery;
    if (isRecord(recovery) && isRecord(recovery.properties)) {
        recovery.properties = {
            ...recovery.properties,
            memory_patch: memoryPatchSchemaHint("recovery"),
        };
    }
    return result;
}
/** The dispatch schema: transport admissibility only. For loopforge_next the
 *  two payloads are stubbed, so every inner defect (memory_patch type,
 *  requiredness, limits, recovery remove, missing fields) reaches the runtime
 *  and is answered with the retryable evaluation_invalid/recovery_invalid
 *  envelope. The outer call, the handle and the scalar arguments stay strict. */
function dispatchInputSchema(name, schema) {
    const result = closeObjectSchemas(schema);
    if (name === "loopforge_dream" && isRecord(result.properties)) {
        // Transport admissibility only: the runtime validates the dream patch and
        // answers with the retryable dream_invalid envelope.
        result.properties.memory_patch = {};
        return result;
    }
    if (name !== "loopforge_next" || !isRecord(result.properties))
        return result;
    result.properties = {
        ...result.properties,
        evaluation: {},
        recovery: {},
    };
    return result;
}
/** MCP tool contracts include the model-visible input and structured output
 *  schemas. The dispatch layer is separate and never published. */
export const TOOL_SCHEMAS = TOOL_BASE_SCHEMAS.map((schema) => ({
    ...schema,
    inputSchema: advertisedInputSchema(schema.name, schema.inputSchema),
    outputSchema: TOOL_OUTPUT_SCHEMAS[schema.name] ?? {
        type: "object",
        additionalProperties: true,
    },
}));
const TOOL_DISPATCH_SCHEMAS = TOOL_BASE_SCHEMAS.map((schema) => ({
    name: schema.name,
    inputSchema: dispatchInputSchema(schema.name, schema.inputSchema),
}));
export class ToolInputValidationError extends Error {
    constructor(message) {
        super(message);
        this.name = "ToolInputValidationError";
    }
}
function typeMatches(value, type) {
    switch (type) {
        case "object": return isRecord(value);
        case "array": return Array.isArray(value);
        case "string": return typeof value === "string";
        case "boolean": return typeof value === "boolean";
        case "number": return typeof value === "number" && Number.isFinite(value);
        case "integer": return typeof value === "number" && Number.isInteger(value);
        case "null": return value === null;
        default: return true; // undeclared type — no constraint
    }
}
function validateSchema(value, schema, path) {
    // v2.14: an explicitly-undefined optional field is the same as absent —
    // output objects carry `key: undefined` after spreads of optional fields.
    if (value === undefined)
        return;
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeMatches(value, type))) {
        throw new ToolInputValidationError(`${path} must be ${types.join(" or ")}`);
    }
    if (types.some((type) => type === "object") && isRecord(value)) {
        const properties = isRecord(schema.properties) ? schema.properties : {};
        if (typeof schema.minProperties === "number" && Object.keys(value).length < schema.minProperties) {
            throw new ToolInputValidationError(path + " requires at least " + schema.minProperties + " field(s)");
        }
        const required = Array.isArray(schema.required)
            ? schema.required.filter((item) => typeof item === "string")
            : [];
        for (const key of required) {
            if (!(key in value)) {
                throw new ToolInputValidationError(`${path}.${key} is required`);
            }
        }
        if (schema.additionalProperties === false) {
            for (const key of Object.keys(value)) {
                if (!Object.hasOwn(properties, key)) {
                    throw new ToolInputValidationError(`${path}.${key} is not allowed`);
                }
            }
        }
        for (const [key, child] of Object.entries(properties)) {
            if (key in value && isRecord(child)) {
                validateSchema(value[key], child, `${path}.${key}`);
            }
        }
        return;
    }
    if (types.some((type) => type === "array") && Array.isArray(value)) {
        if (isRecord(schema.items)) {
            value.forEach((item, index) => validateSchema(item, schema.items, `${path}[${index}]`));
        }
        return;
    }
    if (types.some((type) => type === "string") && typeof value === "string") {
        if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
            throw new ToolInputValidationError(path + " does not match the required pattern");
        }
        // Enforce declared enums — the schemas advertise them, so validation
        // must too (v2.12: view/gateText enums were previously unchecked).
        if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
            throw new ToolInputValidationError(`${path} must be one of: ${schema.enum.join(", ")}`);
        }
        return;
    }
    if ((types.some((type) => type === "number") ||
        types.some((type) => type === "integer")) &&
        typeof value === "number") {
        if (typeof schema.minimum === "number" && value < schema.minimum) {
            throw new ToolInputValidationError(`${path} must be >= ${schema.minimum}`);
        }
        if (typeof schema.maximum === "number" && value > schema.maximum) {
            throw new ToolInputValidationError(`${path} must be <= ${schema.maximum}`);
        }
    }
}
/** Validate a server dispatch against the separate admissibility schema.
 *  The advertised schema is never used here: for loopforge_next the evaluation
 *  and recovery payloads are stubbed, so every inner defect reaches the
 *  runtime and is answered with the retryable evaluation_invalid /
 *  recovery_invalid envelope. The outer call, handle and scalar arguments stay
 *  strict. */
export function validateToolDispatchInput(name, input) {
    const contract = TOOL_DISPATCH_SCHEMAS.find((schema) => schema.name === name);
    if (!contract)
        throw new ToolInputValidationError(`Unknown tool: ${name}`);
    validateSchema(input, contract.inputSchema, "arguments");
}
/** Validate a handler's output against the tool's declared output schema.
 *  v2.14: the schemas were advertised in tools/list but never enforced —
 *  a mismatched output silently violated the declared contract. Throws
 *  ToolInputValidationError on mismatch. */
export function validateToolOutput(name, output) {
    const schema = TOOL_OUTPUT_SCHEMAS[name];
    if (!schema)
        return;
    validateSchema(output, schema, `output.${name}`);
}
/** v3.8: capability warnings for the current policy, merged with the compile's
 *  own warnings, through the ONE capability derivation status also reads.
 *  v4.1.4: the live half comes from the observations the held round actually
 *  captured (its before-evidence): a provider is reported unavailable only
 *  when its capture said so, never because nothing was passed in. Never
 *  persisted. */
function capabilityWarningList(existing, observations) {
    return [...new Set([
            ...(existing ?? []),
            ...deriveEvidenceCapability(getPolicy(), observations).warnings,
        ])];
}
/** v4.1.1: the model-facing result of a prompt-bearing tool (start / next /
 *  resume). The model reads it beside the prompt every round, so it carries
 *  only what the prompt does not: identities, the handle, the context boundary
 *  in structured form, decision facts and the receipt SUMMARY. The evidence
 *  posture is in the prompt (or `stopDetail`), the Agent's own report is not
 *  echoed back, and a checkpoint keeps what a recovery target needs.
 *  `loopforge_status` returns the full posture and receipt on demand. */
function advanceOutput(result) {
    const { evidencePosture: _evidencePosture, agentOutcome: _agentOutcome, agentShouldContinue: _agentShouldContinue, submission_receipt: receipt, checkpoints, warnings, ...rest } = result;
    return {
        ...rest,
        ...(checkpoints
            ? {
                checkpoints: checkpoints.map(({ checkpointId, role, round }) => ({ checkpointId, role, round })),
            }
            : {}),
        ...(warnings && warnings.length > 0 ? { warnings: [...warnings] } : {}),
        ...(receipt ? { submission_receipt: summarizeSubmissionReceipt(receipt) } : {}),
    };
}
/** v3.9.4: the stable envelope for a prompt-projection code defect. */
function projectionErrorResult(error) {
    if (error instanceof ProjectionCoverageError) {
        return {
            error: "projection_incomplete",
            errorMessage: error.message,
            details: { coverage: error.coverage },
        };
    }
    return null;
}
/** v4.1.0: a control decision (pause/stop/lease loss/shutdown) superseded the
 *  request. It is a state condition, not a payload defect. */
function interruptedResult(error) {
    if (error instanceof OperationInterruptedError || error instanceof SessionClosedError) {
        return {
            error: "state_unavailable",
            errorMessage: error.message,
            details: { reason_code: "operation_interrupted" },
        };
    }
    return null;
}
/** Stable state-integrity errors. They are never retryable with the same
 *  payload: the loop data or the operator surface must be repaired first. */
function stateErrorResult(error) {
    if (error instanceof LegacyHistoryError) {
        return {
            error: error.code,
            errorMessage: error.message,
            details: { loopId: error.loopId, rounds: error.rounds },
        };
    }
    if (error instanceof OperatorAcceptanceConflictError) {
        return {
            error: error.code,
            errorMessage: error.message,
            details: { loopId: error.loopId },
        };
    }
    // v4.1.7: a legacy store is reported with its identity and version; storage
    // corruption with its kind. Neither is retryable with the same payload.
    if (error instanceof LegacyStoreError) {
        return {
            error: error.code,
            errorMessage: error.message,
            details: {
                loopId: error.loopId,
                storeVersion: error.storeVersion,
            },
        };
    }
    if (error instanceof StorageCorruptionError) {
        return {
            error: error.code,
            errorMessage: error.message,
            details: {
                kind: error.kind,
                loopId: error.loopId,
            },
        };
    }
    return null;
}
export const TOOL_HANDLERS = {
    async loopforge_start(mgr, input) {
        // A removed or misspelled start argument must not disappear silently: the
        // schema is permissive about extra top-level keys, and the handler used to
        // rebuild StartInput from a whitelist. Without this guard a stale manual
        // (for example one still naming `domain`) produces a successful start with
        // part of the caller's intent ignored.
        const unknownStartArgs = Object.keys(input).filter((key) => !START_INPUT_KEYS.includes(key));
        if (unknownStartArgs.length > 0) {
            // A removed argument is unknown like any other: no per-field history.
            return {
                error: "invalid_argument",
                errorMessage: `unknown loopforge_start argument(s): ${unknownStartArgs.join(", ")}. ` +
                    `Accepted: ${START_INPUT_KEYS.join(", ")}.`,
                details: {
                    unknown: unknownStartArgs,
                    accepted: [...START_INPUT_KEYS],
                },
            };
        }
        const startInput = {
            ...input,
        };
        if (input.criteria !== undefined && !Array.isArray(input.criteria)) {
            return {
                error: "invalid_argument",
                errorMessage: "criteria must be an array of non-empty strings",
            };
        }
        if (typeof startInput.task !== "string" || !startInput.task.trim()) {
            return {
                error: "invalid_argument",
                errorMessage: "task is required and must be non-empty",
            };
        }
        // v2.14: entry-point validation — a bad maxRounds previously passed
        // through and stopped the loop on the first round; an invalid loopId
        // exploded later as an internal storage error instead of a clean
        // argument error.
        if (startInput.maxRounds !== undefined &&
            (!Number.isInteger(startInput.maxRounds) || startInput.maxRounds < 1)) {
            return {
                error: "invalid_argument",
                errorMessage: "maxRounds must be a positive integer",
            };
        }
        if (startInput.loopId !== undefined) {
            try {
                validateLoopId(startInput.loopId);
            }
            catch (error) {
                return {
                    error: "invalid_argument",
                    errorMessage: `invalid loopId: ${error.message}`,
                };
            }
        }
        // A malformed loop_policy.json is a configuration defect, not a bad
        // argument — it must not escape as an opaque JSON-RPC internal error.
        let result;
        try {
            result = await mgr.create(startInput);
        }
        catch (error) {
            if (error instanceof StartCriteriaError) {
                return {
                    ...(error.details ? { details: error.details } : {}),
                    error: "invalid_argument",
                    errorMessage: error.message,
                };
            }
            const interrupted = interruptedResult(error);
            if (interrupted)
                return interrupted;
            const projectionFailure = projectionErrorResult(error);
            if (projectionFailure)
                return projectionFailure;
            const stateFailure = stateErrorResult(error);
            if (stateFailure)
                return stateFailure;
            if (error instanceof LoopExistsError) {
                return {
                    error: error.code,
                    errorMessage: error.message,
                    details: { loopId: error.loopId, reason: error.reason },
                };
            }
            if (error instanceof StartFailureError) {
                return {
                    error: error.code,
                    errorMessage: error.message,
                    details: { retry: "call loopforge_start again" },
                };
            }
            if (error instanceof SessionLeaseConflictError) {
                return {
                    error: "lease_conflict",
                    errorMessage: `loop "${error.loopId}" is owned by another running LoopForge process`,
                };
            }
            return {
                error: "policy_invalid",
                errorMessage: `the runtime policy could not be loaded: ${error.message}`,
            };
        }
        // v3.8: the static capability warning — a loop with no provider or no
        // enabled command can still run; its success claims are recorded as
        // insufficient instead of verified, and the agent is told so up front.
        return advanceOutput({
            ...result,
            warnings: capabilityWarningList(result.warnings, mgr.get(result.sessionId)?.roundSnapshot?.beforeEvidence ?? []),
        });
    },
    async loopforge_next(mgr, input) {
        const output = String(input.output ?? "");
        const rawEval = input.evaluation;
        const rawRecovery = input.recovery;
        const handle = input.submissionHandle;
        const rawInstruction = input.currentUserInstruction;
        let result;
        try {
            if (rawRecovery !== undefined && rawEval !== undefined) {
                // Neither action may run. Use the same identity check and stale
                // re-delivery as the single-action paths, without entering a queue.
                const preflight = mgr.preflightNext(handle);
                if (!("refusal" in preflight)) {
                    return {
                        error: "recovery_invalid",
                        errorMessage: "evaluation and recovery are mutually exclusive",
                    };
                }
                result = preflight.refusal;
            }
            else if (rawRecovery !== undefined) {
                result = await mgr.recover(handle, rawRecovery, rawInstruction !== undefined
                    ? { currentUserInstruction: String(rawInstruction) }
                    : undefined);
            }
            else if (rawEval !== undefined) {
                result = await mgr.advance(handle, output, rawEval, rawInstruction !== undefined
                    ? { currentUserInstruction: String(rawInstruction) }
                    : undefined);
            }
            else if (rawInstruction !== undefined) {
                result = await mgr.recompileHeld(handle, String(rawInstruction));
            }
            else {
                result = await mgr.advance(handle, output, rawEval);
            }
        }
        catch (error) {
            if (error instanceof InvocationInputError) {
                return { error: "invalid_argument", errorMessage: error.message };
            }
            const interrupted = interruptedResult(error);
            if (interrupted)
                return interrupted;
            const projectionFailure = projectionErrorResult(error);
            if (projectionFailure)
                return projectionFailure;
            const stateFailure = stateErrorResult(error);
            if (stateFailure)
                return stateFailure;
            throw error;
        }
        const loopId = result.sessionId
            ? mgr.get(result.sessionId)?.loopId
            : undefined;
        if (result.submissionError) {
            return {
                error: result.submissionError.code,
                errorMessage: result.stopDetail ??
                    (rawRecovery !== undefined
                        ? "the recovery request was rejected"
                        : "the submission was rejected"),
                details: result.submissionError.details,
                ...(result.sessionId ? { sessionId: result.sessionId } : {}),
                ...(loopId ? { loopId } : {}),
                ...(rawInstruction !== undefined ? { incoming: result.incoming ?? { status: "not_received" },
                    inputDelivery: "none" } : {}),
                ...(result.submissionHandle ? { submissionHandle: result.submissionHandle } : {}),
            };
        }
        if (rawInstruction !== undefined && !result.incoming) {
            result = { ...result, incoming: { status: "not_received" }, inputDelivery: "none" };
        }
        return advanceOutput({ ...result, ...(loopId ? { loopId } : {}) });
    },
    async loopforge_dream(mgr, input) {
        const delivery = input.delivery === undefined ? "full" : input.delivery;
        if (delivery !== "full" && delivery !== "effect") {
            return {
                error: "invalid_argument",
                errorMessage: "delivery must be \"full\" or \"effect\"",
            };
        }
        let result;
        try {
            result = await mgr.dream(input.submissionHandle, input.memory_patch, delivery);
        }
        catch (error) {
            const interrupted = interruptedResult(error);
            if (interrupted)
                return interrupted;
            const projectionFailure = projectionErrorResult(error);
            if (projectionFailure)
                return projectionFailure;
            const stateFailure = stateErrorResult(error);
            if (stateFailure)
                return stateFailure;
            throw error;
        }
        const loopId = result.sessionId
            ? mgr.get(result.sessionId)?.loopId
            : undefined;
        if (result.submissionError) {
            return {
                error: result.submissionError.code,
                errorMessage: result.stopDetail ?? "the dream was refused",
                details: result.submissionError.details,
                ...(result.sessionId ? { sessionId: result.sessionId } : {}),
                ...(loopId ? { loopId } : {}),
                ...(result.submissionHandle ? { submissionHandle: result.submissionHandle } : {}),
                ...(result.dream ? { dream: result.dream } : {}),
            };
        }
        if (result.dream?.delivery === "effect") {
            // Reduced delivery: the new handle, what the patch changed and the
            // current stateHash. No prompt, memory body, rules or history.
            return {
                sessionId: result.sessionId,
                ...(loopId ? { loopId } : {}),
                round: result.round,
                ...(result.dream.attempt !== undefined ? { attempt: result.dream.attempt } : {}),
                ...(result.submissionHandle ? { submissionHandle: result.submissionHandle } : {}),
                ...(result.guidanceId ? { guidanceId: result.guidanceId } : {}),
                ...(result.dream.stateHash ? { stateHash: result.dream.stateHash } : {}),
                ...(result.warnings && result.warnings.length > 0
                    ? { warnings: result.warnings }
                    : {}),
                dream: result.dream,
            };
        }
        return advanceOutput({ ...result, ...(loopId ? { loopId } : {}) });
    },
    async loopforge_checkpoint(mgr, input) {
        const result = await mgr.checkpoint(input.submissionHandle);
        if (result.error) {
            return {
                error: String(result.error),
                errorMessage: String(result.errorMessage ?? "the checkpoint was rejected"),
                details: result.details,
                ...(typeof result.sessionId === "string" ? { sessionId: result.sessionId } : {}),
                ...(isRecord(result.submissionHandle)
                    ? { submissionHandle: result.submissionHandle }
                    : {}),
            };
        }
        return { ok: true, ...result };
    },
    async loopforge_status(mgr, input) {
        if (input.view === "current" || input.view === "inputs" ||
            input.view === "memory" || input.view === "history") {
            if (typeof input.loopId !== "string" || !input.loopId || input.sessionId !== undefined)
                return { error: "invalid_argument", errorMessage: "Use loopId with a source view." };
            const { loopId, view, ...query } = input;
            try {
                return mgr.getSourceView(loopId, view, query);
            }
            catch (error) {
                return stateErrorResult(error) ?? { error: "source_unavailable" };
            }
        }
        if (Object.keys(input).some(k => !["sessionId", "loopId", "view", "filter", "round"].includes(k))) {
            return { error: "invalid_argument", errorMessage: "Use inputs or memory for this selector." };
        }
        const view = input.view === "loop" || input.view === "all" ||
            input.view === "audit" || input.view === "explain" ||
            input.view === "handle"
            ? input.view
            : "session";
        const sessionId = String(input.sessionId ?? "");
        const loopId = String(input.loopId ?? "");
        // An expired process ID can fall back to the durable ID. Two live
        // references that disagree must never issue a handle for either loop.
        if (input.filter !== undefined && view !== "explain") {
            return { error: "invalid_argument", errorMessage: "filter requires view=explain" };
        }
        const live = sessionId && (view === "session" || view === "handle")
            ? mgr.get(sessionId) : undefined;
        if (live && loopId && live.loopId !== loopId) {
            return { error: "invalid_argument", errorMessage: "sessionId and loopId refer to different loops" };
        }
        // v4.1.7: view=handle — the minimal re-anchor. It reads ONE history
        // window plus session.json, computes no metrics/receipt/workspace
        // observation, and never claims or renews a lease.
        if (view === "handle") {
            if (!sessionId && !loopId) {
                return {
                    error: "invalid_argument",
                    errorMessage: "sessionId or loopId is required for view=handle",
                };
            }
            const session = live ?? (loopId ? mgr.getByLoopId(loopId) : undefined);
            if (!session) {
                return {
                    error: "session_not_found",
                    errorMessage: sessionId
                        ? `session not found: ${sessionId} (process restarted?) — call loopforge_status view="all" for the loopId, then loopforge_resume`
                        : `no live session for loop "${loopId}" — call loopforge_resume with this loopId`,
                    ...(sessionId ? { sessionId } : {}),
                    ...(loopId ? { loopId } : {}),
                    details: {
                        next: "loopforge_resume",
                        ...(loopId ? { loopId } : {}),
                    },
                };
            }
            const context = mgr.historyContext(session.loopId);
            const state = mgr.getHeldHandleState(session, context);
            const held = heldPromptSnapshot(session);
            return {
                ok: true,
                view: "handle",
                loopId: session.loopId,
                sessionId: session.sessionId,
                round: session.currentRound,
                ...(held ? { attempt: held.attempt } : {}),
                status: mgr.getProjectedSessionStatus(session.loopId, session.status, context),
                pauseReason: session.pauseReason ?? null,
                ...(held?.promptArtifact?.guidanceId
                    ? { guidanceId: held.promptArtifact.guidanceId }
                    : {}),
                submissionHandle: state.handle,
                ...(state.reason ? { reason: state.reason } : {}),
                next: state.next,
            };
        }
        // v2.12: view=all — every persisted loop (formerly loopforge_list).
        // v4.1.7: unreadable directories are reported beside the readable ones and
        // never hide them.
        if (view === "all") {
            return {
                sessions: mgr.list(),
                unreadableLoops: mgr.listUnreadableLoops(),
            };
        }
        // v2.12: view=audit — read-only verification audit.
        if (view === "audit") {
            if (!loopId) {
                return { error: "invalid_argument", errorMessage: "loopId is required for view=audit" };
            }
            try {
                const audit = mgr.getAudit(loopId);
                if (!audit) {
                    return {
                        error: "state_unavailable",
                        errorMessage: `no audit data found for loop "${loopId}"`,
                        sessionId,
                    };
                }
                return audit;
            }
            catch (error) {
                const stateFailure = stateErrorResult(error);
                if (stateFailure)
                    return stateFailure;
                throw error;
            }
        }
        // v3.8: view=explain — the read-only per-round "why" view.
        if (view === "explain") {
            if (!loopId) {
                return { error: "invalid_argument", errorMessage: "loopId is required for view=explain" };
            }
            const round = input.round;
            if (round !== undefined &&
                (typeof round !== "number" || !Number.isSafeInteger(round) || round < 1)) {
                return { error: "invalid_argument", errorMessage: "round must be a positive safe integer" };
            }
            try {
                return mgr.getExplain(loopId, round, parseHistoryFilter(input.filter));
            }
            catch (error) {
                if (error instanceof HistoryFilterError) {
                    return { error: "invalid_argument", errorMessage: error.message };
                }
                const stateFailure = stateErrorResult(error);
                if (stateFailure)
                    return stateFailure;
                throw error;
            }
        }
        // v2.12: view=loop — loop health (formerly loopforge_health).
        if (view === "loop") {
            if (!loopId) {
                return { error: "invalid_argument", errorMessage: "loopId is required for view=loop" };
            }
            try {
                const health = mgr.getHealth(loopId);
                return health ?? {
                    error: "state_unavailable",
                    errorMessage: `no health data for loop "${loopId}"`,
                };
            }
            catch (error) {
                const stateFailure = stateErrorResult(error);
                if (stateFailure)
                    return stateFailure;
                throw error;
            }
        }
        if (!sessionId && !loopId) {
            return {
                error: "invalid_argument",
                errorMessage: "sessionId or loopId is required for view=session",
            };
        }
        // sessionId is a live-process key; loopId is the durable identity. Prefer
        // a live sessionId, then fall back to loopId so a model that kept only the
        // durable key can still read session state in the same process. A stale
        // sessionId after a restart resolves through loopId when both are present.
        const session = live ?? (loopId ? mgr.getByLoopId(loopId) : undefined);
        if (!session) {
            // v4.0.4: a persisted STOPPED loop has no live session, but its
            // committed terminal facts are still readable. This is a projection of
            // committed history — no lease, no session save, no resume side effect.
            // A running/paused/stalled loop with no live session still goes through
            // resume; "no live session" is never treated as "stopped".
            if (loopId) {
                let stopped = null;
                try {
                    stopped = mgr.getStoppedLoopSummary(loopId);
                }
                catch (error) {
                    const stateFailure = stateErrorResult(error);
                    if (stateFailure)
                        return stateFailure;
                    throw error;
                }
                if (stopped) {
                    return {
                        ok: true,
                        loopId,
                        round: stopped.round,
                        status: stopped.sessionStatus ?? "stopped",
                        pauseReason: null,
                        pendingOperatorRequest: null,
                        operatorAssistance: [],
                        operatorAssistanceDiagnostics: [],
                        loopStopReason: stopped.stopReason ?? null,
                        agentOutcome: stopped.agentOutcome ?? null,
                        agentShouldContinue: stopped.agentShouldContinue ?? null,
                        stopDetail: stopped.stopDetail ?? null,
                        last_submission: stopped.submission_receipt ?? null,
                    };
                }
            }
            return {
                error: "session_not_found",
                errorMessage: sessionId
                    ? `session not found: ${sessionId} (process restarted?) — call ` +
                        `loopforge_status with view="all" to find the loopId; if the ` +
                        `held prompt is still in context, call loopforge_status with ` +
                        `that loopId to fetch the current handle; otherwise call ` +
                        `loopforge_resume with it`
                    : `no live session for loop "${loopId}" — call loopforge_resume with this loopId`,
                ...(sessionId ? { sessionId } : {}),
                ...(loopId ? { loopId } : {}),
                details: {
                    next: "loopforge_resume",
                    ...(loopId ? { loopId } : {}),
                },
            };
        }
        // Every live-session-derived projection must use the resolved session's
        // identity. The caller's raw sessionId is empty on a loopId-only query and
        // may be stale when the loopId fallback resolved the session; using it here
        // silently nulled the handle/contract/guidance and forced a full resume.
        const liveSessionId = session.sessionId;
        // v4.1.0: ONE request-phase snapshot for every projection in this view.
        const context = mgr.historyContext(session.loopId);
        const policyMetricsView = mgr.getPolicyMetrics(session.loopId, context);
        // v4.0.3: a live held prompt has no result yet; the last committed
        // receipt is the correct current machine posture then.
        const lastReceipt = mgr.getLastSubmissionReceiptByLoopId(session.loopId, context);
        const posture = session.roundSnapshot?.result?.evidencePosture ??
            lastReceipt?.verification.evidence_posture ??
            null;
        const projectedStatus = mgr.getProjectedSessionStatus(session.loopId, session.status, context);
        // v4.1.0 crash window: persistence says stopped but this process still
        // holds a running session object. Report the committed terminal facts
        // from the SAME stopped-loop summary a cold read uses, instead of a
        // status with no reason or detail.
        const stopFacts = projectedStatus === "stopped" && session.status !== "stopped"
            ? mgr.getStoppedLoopSummary(session.loopId, context)
            : null;
        const operatorAssistance = mgr.getOperatorAssistanceStatus(session, context);
        return {
            sessionId: liveSessionId,
            loopId: session.loopId,
            round: session.currentRound,
            submissionHandle: mgr.getHeldHandleState(session, context).handle,
            ...(session.roundSnapshot?.promptArtifact?.guidanceId
                ? { guidanceId: session.roundSnapshot.promptArtifact.guidanceId }
                : {}),
            recoveryBackups: context.history.views.flatMap(({ recovery }) => recovery?.backup ? [{ transactionId: recovery.transaction_id, ...recovery.backup }] : []),
            checkpoints: session.roundSnapshot
                ? [
                    ...(session.roundSnapshot.beforeCheckpoint
                        ? [session.roundSnapshot.beforeCheckpoint]
                        : []),
                    ...(session.roundSnapshot.checkpoints ?? []),
                ]
                : [],
            beforeCheckpointError: session.roundSnapshot?.beforeCheckpointError ?? null,
            maxRounds: session.maxRounds,
            status: projectedStatus,
            // v4.1.5: the operator-assistance state. The full answer text is the
            // derived state file's job; this read view is the recovery path when
            // that file is missing or stale.
            pauseReason: session.pauseReason ?? null,
            pendingOperatorRequest: mgr.getPendingOperatorRequest(session, context),
            ...operatorAssistance,
            ...(stopFacts
                ? {
                    loopStopReason: stopFacts.stopReason ?? null,
                    stopDetail: stopFacts.stopDetail ?? null,
                }
                : {}),
            evidencePosture: posture,
            agentOutcome: session.roundSnapshot?.result?.agentOutcome ??
                lastReceipt?.agent_outcome ?? null,
            lease: mgr.getLeaseStatus(session.loopId),
            last_submission: lastReceipt,
            last_rollback: mgr.replayRollbacks(session.loopId, context).at(-1) ?? null,
            // v3.8: the ONE capability fact — the static half the compile hashes
            // (what verification is possible) plus the live half rendered from the
            // last baseline. `available` is provider-registry state: reported here
            // and by `doctor`, never hashed.
            capability: deriveEvidenceCapability(getPolicy(), session.roundSnapshot?.beforeEvidence ?? []),
            metrics: {
                // The vault write counters live in the shared policy metrics now;
                // the engine no longer owns a second copy.
                vaultWriteErrors: policyMetricsView.vaultWriteErrors,
                startedAt: session.createdAt,
                sessionAgeSeconds: Math.max(0, Math.floor((Date.now() - session.createdAt) / 1000)),
                policy: policyMetricsView,
            },
        };
    },
    async loopforge_stop(mgr, input) {
        const sessionId = String(input.sessionId ?? "");
        if (!sessionId) {
            return { error: "invalid_argument", errorMessage: "sessionId is required" };
        }
        const session = mgr.get(sessionId);
        if (!session) {
            return {
                error: "session_not_found",
                errorMessage: `session not found: ${sessionId}`,
                sessionId,
            };
        }
        const loopId = session.loopId;
        const roundCursor = session.currentRound;
        // Pre-control snapshot; the stop itself is the durable control decision.
        const preContext = mgr.historyContext(loopId);
        try {
            mgr.delete(sessionId, preContext);
        }
        catch (error) {
            if (error instanceof GovernanceWriteError) {
                return {
                    error: error.code,
                    errorMessage: error.message,
                    sessionId,
                    loopId,
                    details: { reason_code: error.code },
                };
            }
            if (error instanceof SessionLeaseConflictError) {
                return {
                    error: "lease_conflict",
                    errorMessage: error.message,
                    sessionId,
                    loopId,
                    details: { reason_code: "lease_conflict" },
                };
            }
            throw error;
        }
        // v4.1.0: a stop requested while a destructive restore is running is
        // deferred until the restore settles (success applies the stop; failure
        // leaves the loop stalled and resumable). Wait for that bounded window
        // before reporting terminal facts.
        if (mgr.get(sessionId)) {
            await mgr.waitForControl(loopId);
        }
        // v4.0.9: the terminal reason is now a committed governance fact. Read it
        // back so the stop response and a later resume report the same cause.
        // v4.1.0: this is the ONE post-control refresh for this request.
        const summary = mgr.getStoppedLoopSummary(loopId, mgr.historyContext(loopId));
        if (!summary) {
            return {
                error: "restore_pending",
                errorMessage: "The stop is waiting on a pending workspace restore. The loop stays " +
                    "stalled and resumable; call loopforge_resume to retry the restore.",
                sessionId,
                loopId,
                details: { reason_code: "restore_pending" },
            };
        }
        return {
            ok: true,
            success: true,
            sessionId,
            loopId,
            roundCursor,
            sessionStatus: "stopped",
            loopStopReason: summary?.stopReason ?? MANUAL_STOP_REASON,
        };
    },
    async loopforge_pause(mgr, input) {
        const sessionId = String(input.sessionId ?? "");
        if (!sessionId) {
            return { error: "invalid_argument", errorMessage: "sessionId is required" };
        }
        const result = Object.hasOwn(input, "submissionHandle")
            ? mgr.pauseIfHeld(sessionId, input.submissionHandle)
            : mgr.pause(sessionId);
        if (!result)
            return {
                error: "submission_handle_mismatch",
                errorMessage: "Conditional pause refused. The session must still own the same idle, live prompt. Check loopforge_status.",
            };
        return { ...result };
    },
    async loopforge_replay(mgr, input) {
        const sessionId = String(input.sessionId ?? "");
        const loopId = String(input.loopId ?? "");
        if (!sessionId && !loopId) {
            return {
                error: "invalid_argument",
                errorMessage: "sessionId or loopId is required — pass loopId to replay a loop " +
                    "after a restart (no live session)",
            };
        }
        // v4.0.2: an explicit window is validated at the tool boundary. The
        // backend owns the rule; the boundary only converts the type.
        const windowOptions = {};
        try {
            windowOptions.filter = parseHistoryFilter(input.filter);
        }
        catch (error) {
            if (error instanceof HistoryFilterError) {
                return { error: "invalid_argument", errorMessage: error.message };
            }
            throw error;
        }
        for (const name of ["start", "end"]) {
            const value = input[name];
            if (value === undefined)
                continue;
            if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
                return {
                    error: "invalid_argument",
                    errorMessage: `${name} must be a positive integer`,
                };
            }
            windowOptions[name] = value;
        }
        const pageFor = (resolvePage) => {
            try {
                return resolvePage();
            }
            catch (error) {
                if (error instanceof ReplayWindowError) {
                    return { error: "invalid_argument", errorMessage: error.message };
                }
                throw error;
            }
        };
        // Live session first: it disambiguates re-used loopIds and the session
        // registry is the cheapest lookup.
        if (sessionId) {
            const session = mgr.get(sessionId);
            if (session) {
                if (loopId && session.loopId !== loopId) {
                    return { error: "invalid_argument", errorMessage: "sessionId and loopId refer to different loops" };
                }
                const context = mgr.historyContext(session.loopId);
                const page = pageFor(() => mgr.replayPage(sessionId, windowOptions, context));
                if ("error" in page)
                    return page;
                return {
                    sessionId,
                    loopId: session.loopId,
                    timeline: page.timeline,
                    window: page.window,
                    ...(page.query ? { query: page.query } : {}),
                    rollbacks: page.rollbacks,
                    legacyRounds: page.legacyRounds,
                };
            }
            // v3.3.1: session not in memory (restart). Fall through to the vault
            // path when a loopId was also provided; otherwise say so plainly.
            if (!loopId) {
                return {
                    error: "session_not_found",
                    errorMessage: `session not found: ${sessionId} (process restarted?) — ` +
                        "pass loopId to replay from the vault",
                    sessionId,
                };
            }
        }
        // Vault-direct replay — the timeline lives in the committed round
        // documents, not in the session registry. ONE snapshot feeds page,
        // rollbacks and the legacy report.
        const context = mgr.historyContext(loopId);
        const page = pageFor(() => mgr.replayPageByLoop(loopId, windowOptions, context));
        if ("error" in page)
            return page;
        if (page.window.totalRounds === 0 && !context.history.views.length && !context.history.legacyRounds.length) {
            return {
                error: "state_unavailable",
                errorMessage: `no committed rounds found for loop "${loopId}"`,
            };
        }
        // sessionId omitted on the vault path (its output schema is string-only).
        return {
            ...(sessionId ? { sessionId } : {}),
            loopId,
            timeline: page.timeline,
            window: page.window,
            ...(page.query ? { query: page.query } : {}),
            rollbacks: page.rollbacks,
            legacyRounds: page.legacyRounds,
        };
    },
    async loopforge_resume(mgr, input) {
        const loopId = String(input.loopId ?? "");
        if (!loopId) {
            return { error: "invalid_argument", errorMessage: "loopId is required" };
        }
        try {
            validateLoopId(loopId);
        }
        catch (error) {
            return {
                error: "invalid_argument",
                errorMessage: `invalid loopId: ${error.message}`,
            };
        }
        const inputs = {
            ...(input.invocationLost === true ? { invocationLost: true } : {}),
            ...(input.currentUserInstruction !== undefined
                ? { currentUserInstruction: String(input.currentUserInstruction) }
                : {}),
        };
        // Paused recovery must run first so the persisted status is atomically
        // changed back to running before a prompt is returned.
        let result;
        try {
            result = await mgr.unpause(loopId, inputs);
            if (!result) {
                result = await mgr.resume(loopId, inputs);
            }
        }
        catch (error) {
            if (error instanceof InvocationInputError) {
                return { error: "invalid_argument", errorMessage: error.message };
            }
            const interrupted = interruptedResult(error);
            if (interrupted)
                return interrupted;
            if (error instanceof SessionLeaseConflictError) {
                return {
                    error: "lease_conflict",
                    errorMessage: `loop "${error.loopId}" is owned by another running LoopForge process`,
                    details: { reason_code: "lease_conflict" },
                    loopId,
                };
            }
            const projectionFailure = projectionErrorResult(error);
            if (projectionFailure)
                return projectionFailure;
            const stateFailure = stateErrorResult(error);
            if (stateFailure)
                return stateFailure;
            throw error;
        }
        if (!result) {
            return {
                error: "state_unavailable",
                errorMessage: `no saved session found for loop "${loopId}"`,
                loopId,
            };
        }
        // A resume can return a refusal instead of throwing (e.g. the lease
        // owner is still active). A prompt-less refusal is not a terminal loop.
        const output = advanceOutput({ ...result, loopId });
        if (result.submissionError) {
            return {
                ...output,
                error: result.submissionError.code,
                errorMessage: result.stopDetail ?? "The resume request was rejected",
                details: result.submissionError.details,
            };
        }
        return output;
    },
    async loopforge_operator_assist(mgr, input) {
        const preflight = mgr.preflightAssistance(input.submissionHandle);
        if ("refusal" in preflight)
            return mgr.assistanceFailureRecord(preflight.refusal);
        const invalid = (message) => ({
            error: "assistance_invalid",
            errorMessage: message,
        });
        const operation = input.operation;
        if (operation !== "request" && operation !== "respond") {
            return invalid("operation must be \"request\" or \"respond\"");
        }
        const forbidden = (keys) => {
            const present = keys.filter((key) => input[key] !== undefined);
            return present.length > 0
                ? invalid(`${present.join(", ")} ${present.length === 1 ? "is" : "are"} not ` +
                    `valid with operation="${operation}"`)
                : null;
        };
        if (operation === "request") {
            const bad = forbidden(["requestId", "response"]);
            if (bad)
                return bad;
            const question = typeof input.question === "string"
                ? input.question.trim()
                : "";
            const blocker = typeof input.blocker === "string"
                ? input.blocker.trim()
                : "";
            if (!question)
                return invalid("question is required for operation=\"request\"");
            if (question.length > 1000) {
                return invalid("question must be at most 1000 characters");
            }
            if (!blocker)
                return invalid("blocker is required for operation=\"request\"");
            if (blocker.length > 1000) {
                return invalid("blocker must be at most 1000 characters");
            }
            let context;
            if (input.context !== undefined) {
                if (typeof input.context !== "string") {
                    return invalid("context must be a string");
                }
                const trimmed = input.context.trim();
                if (trimmed.length > 2000) {
                    return invalid("context must be at most 2000 characters");
                }
                if (trimmed.length > 0)
                    context = trimmed;
            }
            let attempted;
            if (input.attempted !== undefined) {
                if (!Array.isArray(input.attempted) || input.attempted.length > 20) {
                    return invalid("attempted must be an array of at most 20 strings");
                }
                const items = [];
                for (const item of input.attempted) {
                    if (typeof item !== "string") {
                        return invalid("attempted entries must be strings");
                    }
                    const trimmed = item.trim();
                    if (trimmed.length === 0 || trimmed.length > 300) {
                        return invalid("each attempted entry must be 1..300 characters after trimming");
                    }
                    items.push(trimmed);
                }
                if (items.length > 0)
                    attempted = items;
            }
            return mgr.requestOperatorAssistance(input.submissionHandle, {
                question,
                blocker,
                ...(context !== undefined ? { context } : {}),
                ...(attempted !== undefined ? { attempted } : {}),
            });
        }
        const bad = forbidden(["question", "blocker", "context", "attempted"]);
        if (bad)
            return bad;
        const requestId = typeof input.requestId === "string"
            ? input.requestId.trim()
            : "";
        if (!isOperatorAssistanceRequestId(requestId)) {
            return invalid("requestId must be the oa-... id returned by operation=\"request\"");
        }
        const response = typeof input.response === "string"
            ? input.response.trim()
            : "";
        if (!response)
            return invalid("response is required for operation=\"respond\"");
        if (response.length > 8000) {
            return invalid("response must be at most 8000 characters");
        }
        const result = await mgr.respondToOperatorAssistance(input.submissionHandle, requestId, response);
        if (result.submissionError)
            return mgr.assistanceFailureRecord(result);
        return advanceOutput({ ...result, loopId: preflight.session.loopId });
    },
};
//# sourceMappingURL=tools.js.map