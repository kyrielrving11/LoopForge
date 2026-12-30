/** Minimal MCP JSON-RPC server for LoopForge tools.
 *
 * LoopForge intentionally does not implement MCP Tasks: the external Agent
 * owns long-running execution while LoopForge persists round state.
 */
import { validTrustedInput } from "../round-sources.js";
import { LOOP_MEMORY_LIMITS } from "../memory-patch.js";
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import { parseTransition } from "./host-control.js";
import { SessionManager } from "./session.js";
import { TOOL_HANDLERS, startTool, TOOL_SCHEMAS, HOSTED_TOOL_SCHEMAS, DIAGNOSTIC_VIEWS, ToolInputValidationError, validateToolDispatchInput, validateToolOutput, } from "./tools.js";
import { isRecord } from "../token-utils.js";
import { COMPRESSED_PROMPT_ROUTING, ROUND_WORK_LOGIC, renderRoundGuidance } from "../round-guidance.js";
import { VERSION } from "../version.js";
import { DELIVERY_RULES } from "../context-delivery.js";
import { selectorView, STATUS_SELECTORS } from "../source-views.js";
import { memorySelectors } from "../memory-query.js";
import { DEFAULT_DREAM_DELIVERY } from "../protocol.js";
const SERVER_INFO = { name: "loopforge-mcp", version: VERSION };
/** v3.8: Error codes whose fix is a corrected payload the agent may resend.
 *  Everything else is a state/transport condition. */
const RETRYABLE_ERROR_CODES = new Set([
    "evaluation_invalid",
    "dream_invalid",
    "assistance_invalid",
    "recovery_invalid",
    "policy_invalid",
    "start_failed",
    "submission_handle_required",
    "submission_handle_mismatch",
    "invalid_argument",
    "checkpoint_failed",
]);
/** v3.8: The uniform tool result envelope. A handler returns the stable code in
 *  `error` and the human sentence in `errorMessage` (absent → the code is also
 *  the message, for the errors whose code IS self-explanatory); every other
 *  result is `ok: true` with its payload unchanged. */
export function applyToolEnvelope(output) {
    // v3.9.4: a post-commit projection defect carries its own field so it never
    // masquerades as a submission refusal. It is always a non-retryable code.
    if (isRecord(output.projectionError)) {
        const projection = output.projectionError;
        const { projectionError: _projectionError, ...rest } = output;
        return {
            ok: false,
            error: {
                code: "projection_incomplete",
                message: typeof output.stopDetail === "string"
                    ? output.stopDetail
                    : "prompt projection incomplete",
                retryable: false,
                details: isRecord(projection.details) ? projection.details : {},
            },
            ...rest,
        };
    }
    const code = typeof output.error === "string" ? output.error : null;
    if (code === null)
        return { ok: true, ...output };
    const { error: _error, errorMessage, details, sessionId, submissionHandle, ...rest } = output;
    return {
        ok: false,
        error: {
            code,
            message: typeof errorMessage === "string" && errorMessage.length > 0 ? errorMessage : code,
            retryable: output.sessionStatus !== "stalled" && output.stopReason !== "stalled" &&
                RETRYABLE_ERROR_CODES.has(code),
            ...(typeof sessionId === "string" ? { sessionId } : {}),
            ...(isRecord(submissionHandle) ? { submissionHandle } : {}),
            ...(details !== undefined ? { details } : {}),
        },
        ...rest,
    };
}
/** Keep verification material on the supervisor side. Only project known
 * envelope fields, never rewrite source text, human IDs or memory references. */
function agentReceipt(result) {
    const { prompt, loopId, sessionId, submissionHandle, guidanceId, stateHash, deliveryRef, contextReason, contextMode, level, requestId, answeredRequestId, pendingOperatorRequestId, lease, metrics, ...visible } = result;
    if (isRecord(visible.pendingOperatorRequest)) {
        const { requestId, ...question } = visible.pendingOperatorRequest;
        visible.pendingOperatorRequest = question;
    }
    if (isRecord(visible.error)) {
        const { code, message, retryable, details } = visible.error;
        if (code === "submission_handle_mismatch" || code === "submission_handle_required") {
            visible.error = { code, message: "Work changed. Review loopforge_status(view=current) before deciding whether to retry.", retryable };
        }
        else if (code === "assistance_pending") {
            delete visible.stopDetail;
            visible.error = { code, retryable, message: 'Check pendingOperatorRequest in loopforge_status(view="session"). If awaiting_operator, ' +
                    'ask that question and relay the actual answer with loopforge_operator_assist(operation="respond"). ' +
                    'Otherwise ask the host to resume.' };
        }
        else if (code === "session_not_found") {
            visible.error = { code, message: "The host must restore the session. Check history before repeating any action.", retryable };
        }
        else {
            visible.error = { code, message, retryable, details };
        }
    }
    if (isRecord(visible.submission_receipt)) {
        const { transaction_id, round_id, ...receipt } = visible.submission_receipt;
        visible.submission_receipt = receipt;
    }
    return JSON.stringify(visible);
}
/** A hosted read needs no private delivery receipt. Project the page once,
 * after validation and pagination. Never traverse source bodies or fragments. */
function hostedRead(page, view) {
    if (view === "loop") {
        const { loopId, ...counts } = page;
        if (isRecord(counts.policy_metrics)) {
            const { loopId, ...metrics } = counts.policy_metrics;
            counts.policy_metrics = metrics;
        }
        return counts;
    }
    const unbind = (example) => { if (isRecord(example))
        delete example.loopId; };
    if (page.view === "help" && isRecord(page.guide)) {
        delete page.guide.binding;
        unbind(page.guide.example);
        if (isRecord(page.guide.example))
            delete page.guide.example.submissionHandle;
    }
    if (page.scope !== "visible_branch" || !Array.isArray(page.items))
        return page;
    const { loopId, branchId, version, rules, scope, event, purpose, snapshotRef, gaps, ...read } = page;
    if (Array.isArray(gaps) && gaps.length)
        read.gaps = gaps;
    // Only selected work, input and comparison reads support follow-up pinning.
    if (read.view === "inputs" || (read.view === "current" && read.select) || read.select === "compare")
        read.snapshotRef = snapshotRef;
    unbind(read.readCurrentExample);
    return read;
}
// Infer only when view is omitted. The selected handler still checks every argument.
function implicitStatusView(args) {
    if (args.topic !== undefined)
        return "help";
    if (args.section === "delivery")
        return "explain";
    return selectorView(args.select) ??
        (memorySelectors.some(key => Object.hasOwn(args, key)) ? "memory" : undefined);
}
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
    "2024-11-05",
    "2025-03-26",
    "2025-06-18",
]);
const LATEST_PROTOCOL_VERSION = "2025-06-18";
const UNCERTAIN_SUBMISSION = "If submission is uncertain, check view=session and view=history before retrying. Verify external effects at their destination.";
// The supervisor owns startup, leases and conversation recovery in hosted mode.
const HOSTED_INSTRUCTIONS = [
    "Tools are bound to this loop and held work. Supply only the listed arguments.",
    ROUND_WORK_LOGIC,
    "Save a method or judgment mid-round with loopforge_dream. Check dream.applied for edits.",
    "Read submission_receipt when returned. A successful fresh handoff or stop ends this conversation without a reply.",
    UNCERTAIN_SUBMISSION,
    COMPRESSED_PROMPT_ROUTING,
].join("\n");
const WORK_INSTRUCTIONS = [
    "loopforge_dream revises held memory and never ends the round. ",
    "loopforge_checkpoint saves a restore point.\n",
    "Recovery needs a checkpoint ID (ck-...), never a round number. ",
    "Follow the `loopforge_next` tool schema for field meanings and legal shape. ",
    "Use supplied IDs for existing references.\n",
    // The opening carries work boundaries. Tool schemas own argument semantics.
    renderRoundGuidance("server"), " ",
    "Check submission_receipt after evaluation and dream.applied after Dream. ",
    UNCERTAIN_SUBMISSION, " Reports are claims. ",
    "Observations are facts, never verdicts. Use MCP directly.",
].join("");
export const SERVER_INSTRUCTIONS = "If you manage startup, check loopforge_status(view=all) then use " +
    "loopforge_resume for an existing objective or loopforge_start for a new one. " +
    "Keep loopId. Use sessionId for live controls. Copy submissionHandle unchanged from the latest result or loopforge_status(view=handle). For a lost invocation use " +
    "loopforge_resume(loopId, invocationLost: true).\n" + WORK_INSTRUCTIONS;
class JsonRpcError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = "JsonRpcError";
    }
}
function isJsonRpcRequest(value) {
    if (!isRecord(value))
        return false;
    if (value.jsonrpc !== "2.0" || typeof value.method !== "string")
        return false;
    if ("id" in value && value.id !== undefined &&
        typeof value.id !== "string" && typeof value.id !== "number")
        return false;
    return !("params" in value && value.params !== undefined && !isRecord(value.params));
}
function errorResponse(id, code, message) {
    return JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}
function okResponse(id, result) {
    return id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id, result });
}
/** v4.1.0: every request is handled independently. JSON-RPC ids attribute
 *  responses; the per-loop queue and the synchronous control lane provide the
 *  ordering that matters. A global request promise chain would make one slow
 *  evidence command block status/pause/stop. */
/** v4.1.0: a single writer for stdout with backpressure and EPIPE tolerance.
 *  Concurrent handlers may complete out of order; the writer keeps whole
 *  lines intact and shutdown drains it. */
class ResponseWriter {
    tail = Promise.resolve();
    failed = false;
    write(line) {
        if (!line || this.failed)
            return;
        this.tail = this.tail.then(() => new Promise((resolveWrite) => {
            if (this.failed) {
                resolveWrite();
                return;
            }
            try {
                process.stdout.write(`${line}\n`, (error) => {
                    if (error)
                        this.fail(error);
                    resolveWrite();
                });
            }
            catch (error) {
                this.fail(error);
                resolveWrite();
            }
        }));
    }
    /** A closed client pipe must not crash the server. Later responses are
     *  dropped; the process can finish its in-flight work and exit cleanly. */
    fail(error) {
        if (this.failed)
            return;
        this.failed = true;
        process.stderr.write(`[loopforge-mcp] stdout closed: ${String(error)}\n`);
    }
    async drain() {
        await this.tail.catch(() => { });
    }
}
export class McpServer {
    maxToolResultBytes;
    mgr;
    channel = process.env.LOOPFORGE_HOST_CHANNEL || undefined;
    hostQueue = Promise.resolve();
    writer = new ResponseWriter();
    interface;
    closing = false;
    shutdownPromise;
    /** Optional trusted channel limit on the serialized MCP CallToolResult.
     * No limit is inferred from the prompt's soft character target. */
    constructor(store, maxToolResultBytes = Infinity) {
        this.maxToolResultBytes = maxToolResultBytes;
        if (maxToolResultBytes !== Infinity &&
            (!Number.isSafeInteger(maxToolResultBytes) || maxToolResultBytes < 1))
            throw new RangeError("Expected a positive transport size in UTF-8 bytes");
        // A private stdio endpoint, never inherited by workspace commands.
        delete process.env.LOOPFORGE_HOST_CHANNEL;
        this.mgr = new SessionManager(store, undefined, undefined, maxToolResultBytes, this.channel ? "hosted" : "standalone");
    }
    start() {
        const resumed = this.channel ? 0 : this.mgr.autoResumeAll();
        if (resumed > 0) {
            process.stderr.write(`[loopforge-mcp] auto-resumed ${resumed} session(s)\n`);
        }
        // stdout errors (EPIPE in particular) must never surface as an unhandled
        // stream error.
        process.stdout.on("error", (error) => this.writer.fail(error));
        const rl = createInterface({ input: process.stdin });
        this.interface = rl;
        rl.on("line", (line) => {
            void this.handleLine(line).catch((error) => {
                process.stderr.write(`[loopforge-mcp] request error: ${String(error)}\n`);
            });
        });
        rl.once("close", () => { void this.shutdown(); });
        process.stderr.write(`[loopforge-mcp] v${SERVER_INFO.version} started\n`);
    }
    /** v4.1.0: closing = stop intake → abort/drain loop queues → flush terminal
     *  notifications → drain the writer → release leases. Idempotent. */
    async shutdown(options = {}) {
        if (this.shutdownPromise)
            return this.shutdownPromise;
        this.closing = true;
        this.shutdownPromise = (async () => {
            try {
                this.interface?.close();
            }
            catch {
                // Already closed.
            }
            await this.mgr.shutdown(options);
            await this.writer.drain();
            this.mgr.close();
        })();
        return this.shutdownPromise;
    }
    emitResponse(response) {
        this.trace("response", response);
        this.writer.write(response);
    }
    async handleLine(line) {
        if (this.closing)
            return;
        let parsed;
        try {
            parsed = JSON.parse(line);
        }
        catch {
            this.trace("request", line);
            this.emitResponse(errorResponse(undefined, -32700, "Parse error"));
            return;
        }
        this.trace("request", line, parsed);
        if (!isJsonRpcRequest(parsed)) {
            this.emitResponse(errorResponse(undefined, -32600, "Invalid Request"));
            return;
        }
        if (parsed.id === undefined)
            return;
        try {
            const result = await this.dispatch(parsed);
            this.emitResponse(okResponse(parsed.id, result));
        }
        catch (error) {
            if (this.closing)
                return;
            const message = error instanceof Error ? error.message : String(error);
            const code = error instanceof JsonRpcError ? error.code : -32603;
            this.emitResponse(errorResponse(parsed.id, code, message));
        }
    }
    trace(direction, payload, request) {
        const path = process.env.LOOPFORGE_MCP_TRACE;
        if (!path || !payload)
            return;
        try {
            // The raw envelopes can carry a private host credential, confirmation
            // digests, user material and handles. Even RPC IDs are caller supplied.
            const rpc = isJsonRpcRequest(request) ? request : undefined;
            const method = rpc && ["initialize", "notifications/initialized",
                "ping", "tools/list", "tools/call", "loopforge/host"].includes(rpc.method)
                ? rpc.method : undefined;
            const name = method === "tools/call" ? rpc?.params?.name : undefined;
            const tool = typeof name === "string" && Object.hasOwn(TOOL_HANDLERS, name) ? name : undefined;
            const event = { direction, bytes: Buffer.byteLength(payload), method, tool };
            appendFileSync(path, JSON.stringify(event) + "\n", "utf8");
        }
        catch {
            // Diagnostics must never change MCP behavior.
        }
    }
    async dispatch(req) {
        if (!this.channel || (req.method !== "loopforge/host" && req.method !== "tools/call"))
            return this.route(req);
        // A single controlled peer. Admission and the mutation must stay together.
        const run = this.hostQueue.then(() => this.route(req));
        this.hostQueue = run.then(() => { }, () => { });
        return run;
    }
    async hostCommand(p) {
        if (!this.channel || p.channel !== this.channel || typeof p.loopId !== "string")
            throw new JsonRpcError(-32601, "Host control unavailable");
        if (p.action === "start") {
            if (!isRecord(p.args) || p.args.loopId !== p.loopId || !validTrustedInput(p.input))
                throw new JsonRpcError(-32602, "Invalid host start");
            return { ...await this.executeTool("loopforge_start", p.args, undefined, p.input) };
        }
        if (p.action === "compact") {
            const notice = this.mgr.compactWork(p.loopId, p.generation, p.instance, p.submissionHandle);
            if (!notice || Buffer.byteLength(JSON.stringify({ notice })) > this.maxToolResultBytes)
                throw new JsonRpcError(-32602, "Cannot confirm current held work for compact recovery");
            return { notice };
        }
        const state = this.mgr.hostState(p.loopId);
        if (p.action === "inspect")
            return { control: state };
        if (p.action === "answer") {
            // Reconnection has no active instance. Resolve only the saved question
            // through the usual handle, validation and lease checks. This does not
            // grant the reconnecting peer general tool admission.
            if (typeof p.requestId !== "string" || !p.requestId.trim() || typeof p.response !== "string" ||
                !p.response.trim() || p.generation !== (state?.generation ?? 0))
                throw new JsonRpcError(-32602, "Invalid operator answer or inactive host generation");
            const waiting = await this.mgr.unpause(p.loopId, undefined, {
                requestId: p.requestId, generation: p.generation,
            });
            if (waiting?.pauseReason !== "operator_assistance" || !waiting.submissionHandle)
                throw new JsonRpcError(-32602, "No matching pending operator request");
            return { ...await this.executeTool("loopforge_operator_assist", {
                    operation: "respond", submissionHandle: waiting.submissionHandle,
                    requestId: p.requestId, response: p.response,
                }) };
        }
        if (p.action === "input") {
            if (p.mode !== "append" && p.mode !== "initialize")
                throw new JsonRpcError(-32602, "Invalid input admission mode");
            const session = this.mgr.getByLoopId(p.loopId);
            if (!session || !isRecord(p.submissionHandle) || p.submissionHandle.sessionId !== session.sessionId ||
                !state || state.generation !== p.generation || state.phase === "released" ||
                (p.mode === "initialize" && state.phase !== "prepared"))
                throw new JsonRpcError(-32602, "Inactive host input channel");
            return { work: await this.mgr.receiveInput(p.submissionHandle, p.input, p.mode) };
        }
        return this.mgr.transitionHost(p.loopId, p.submissionHandle, parseTransition(p));
    }
    async route(req) {
        if (req.method === "initialize") {
            const requestedVersion = typeof req.params?.protocolVersion === "string"
                ? req.params.protocolVersion
                : "";
            const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
                ? requestedVersion
                : LATEST_PROTOCOL_VERSION;
            return {
                // Negotiate the client's synchronous MCP revision. LoopForge does not
                // advertise Tasks, so newer task-capable revisions remain unsupported.
                protocolVersion,
                capabilities: { tools: { listChanged: false }, experimental: {
                        "loopforge/context": {
                            rules: DELIVERY_RULES, readViews: ["current", "inputs", "memory", "history"],
                            selectors: STATUS_SELECTORS,
                            initialExcerpt: "utf16_end_exclusive",
                            opening: ["held", "successor", "request"],
                            confirmation: this.channel ? "host_control_v3" : "trusted_library_only",
                            ...(this.channel ? { continuation: "native_receipt_v1", trustedStart: true } : { explainSection: "delivery" }),
                            ...(Number.isFinite(this.maxToolResultBytes) ? { maxToolResultBytes: this.maxToolResultBytes } : {}),
                        },
                        "loopforge/memory": {
                            patchBytes: LOOP_MEMORY_LIMITS.patchBytes, pageBytes: LOOP_MEMORY_LIMITS.pageBytes,
                            displayBytes: LOOP_MEMORY_LIMITS.displayBytes, unit: "UTF-8",
                            sources: ["initial", "input", "before", "committed_after", "provider_result", "memory_version"],
                            revisit: ["mark", "clear"], defaultDreamDelivery: DEFAULT_DREAM_DELIVERY,
                        },
                    } },
                serverInfo: SERVER_INFO,
                instructions: this.channel ? HOSTED_INSTRUCTIONS : SERVER_INSTRUCTIONS,
            };
        }
        if (req.method === "tools/list") {
            return { tools: this.channel ? HOSTED_TOOL_SCHEMAS : TOOL_SCHEMAS };
        }
        if (req.method === "loopforge/host")
            return this.hostCommand(req.params ?? {});
        if (req.method !== "tools/call") {
            throw new JsonRpcError(-32601, `Unknown method: ${req.method}`);
        }
        const params = req.params ?? {};
        if (typeof params.name !== "string" || !params.name) {
            throw new JsonRpcError(-32602, "tools/call requires a tool name");
        }
        if (params.arguments !== undefined && !isRecord(params.arguments)) {
            throw new JsonRpcError(-32602, "tools/call arguments must be an object");
        }
        if ("task" in params) {
            throw new JsonRpcError(-32602, "LoopForge tools do not support MCP Tasks; let the Agent drive the loop");
        }
        // Ownership comes from the private peer, never the tool payload. The
        // ordinary MCP path retains per-loop scheduling and immediate control.
        let args = params.arguments ?? {};
        let turn;
        if (params.name === "loopforge_status") {
            if (args.view === undefined) {
                const view = implicitStatusView(args) ?? (this.channel ? "current" : undefined);
                if (view)
                    args = { ...args, view };
            }
            if (this.channel && typeof args.view === "string" && DIAGNOSTIC_VIEWS.includes(args.view))
                throw new JsonRpcError(-32602, "Use standalone LoopForge for diagnostics. Work history is available via view=history.");
        }
        else {
            const sessionId = isRecord(args.submissionHandle) ? args.submissionHandle.sessionId : args.sessionId;
            const loopId = typeof args.loopId === "string" ? args.loopId :
                typeof sessionId === "string" ? this.mgr.get(sessionId)?.loopId : undefined;
            const controlled = !!this.channel && params.channel === this.channel;
            if (this.channel && !controlled)
                throw new JsonRpcError(-32602, "Missing supervisor admission");
            const owner = typeof loopId === "string" ? this.mgr.hostState(loopId) : undefined;
            const resume = params.name === "loopforge_resume";
            const start = params.name === "loopforge_start";
            const allowed = owner
                ? controlled && !start && params.generation === owner.generation &&
                    (resume || (owner.phase === "active" && owner.instance?.instanceId === params.instanceId))
                : !this.channel || start || resume;
            if (!allowed && controlled && !loopId && args.submissionHandle !== undefined)
                throw new JsonRpcError(-32602, 'Work version unavailable. Check loopforge_status(view=current) before retrying.');
            if (!allowed)
                throw new JsonRpcError(-32602, "Inactive host generation");
            if (controlled && owner && typeof loopId === "string" && params.name === "loopforge_next" &&
                args.evaluation && args.currentUserInstruction === undefined && args.recovery === undefined) {
                const session = this.mgr.getByLoopId(loopId);
                if (session)
                    turn = this.mgr.continuity.begin(session, owner, args.submissionHandle, params.retainedPrompt);
            }
        }
        return this.executeTool(params.name, args, turn);
    }
    async executeTool(name, args, turn, first) {
        const handler = TOOL_HANDLERS[name];
        if (!handler)
            throw new JsonRpcError(-32602, `Unknown tool: ${name}`);
        try {
            validateToolDispatchInput(name, args, this.channel ? "hosted" : "standalone");
        }
        catch (error) {
            if (error instanceof ToolInputValidationError) {
                throw new JsonRpcError(-32602, error.message);
            }
            throw error;
        }
        const canonical = first ? await startTool(this.mgr, args, first) : await handler(this.mgr, args);
        const output = turn?.project(canonical) ?? canonical;
        // v3.8: the uniform tool result envelope — every tool answers with
        // { ok: true, ...payload } or { ok: false, error: ToolError }. Handlers
        // keep returning their in-band error string; this boundary is the single
        // place that turns it into the wire contract.
        let wrapped = applyToolEnvelope(output);
        // v2.14: enforce the declared output contracts — a handler output that
        // violates its outputSchema is a contract bug, surfaced as a clean
        // JSON-RPC error instead of silently shipping a schema-violating result.
        try {
            validateToolOutput(name, wrapped);
        }
        catch (error) {
            if (error instanceof ToolInputValidationError) {
                throw new JsonRpcError(-32603, `Tool "${name}" returned schema-violating output: ${error.message}`);
            }
            throw error;
        }
        const isError = wrapped.ok === false;
        if (this.channel && name === "loopforge_status" && !isError)
            wrapped = hostedRead(wrapped, args.view);
        // Extract the compiled prompt (present in start/next/resume responses).
        // MCP content annotations signal priority to the host so it can
        // preserve critical assistant-facing content during compaction.
        const prompt = typeof output.prompt === "string" && output.prompt.length > 0
            ? output.prompt
            : null;
        const content = [];
        if (prompt) {
            // Primary: the actionable prompt as raw text — no JSON wrapper so
            // the model reads the instructions immediately.
            content.push({
                type: "text",
                text: prompt,
                annotations: { priority: 1.0, audience: ["assistant"] },
            });
            // Secondary: structured metadata (sessionId, round, level, warnings,
            // enforcementAction, etc.) without the prompt.
            const { prompt: _prompt, ...meta } = wrapped;
            content.push({
                type: "text",
                text: JSON.stringify(meta),
                annotations: { priority: 0.3, audience: ["assistant"] },
            });
        }
        else if (isError) {
            content.push({
                type: "text",
                text: JSON.stringify(wrapped),
                annotations: { priority: 1.0, audience: ["user", "assistant"] },
            });
        }
        else {
            // Non-prompt tools
            content.push({
                type: "text",
                text: JSON.stringify(wrapped),
                annotations: { priority: 0.5, audience: ["assistant"] },
            });
        }
        // Protocol 2024-11-05 defines CallToolResult as content plus optional
        // isError. Newer structuredContent fields make strict older clients reject
        // otherwise valid success responses as an unknown result variant.
        const result = isError ? { content, isError: true } : { content };
        if (this.channel && (name === "loopforge_next" || name === "loopforge_dream" ||
            name === "loopforge_operator_assist" || name === "loopforge_checkpoint" ||
            (name === "loopforge_status" && args.view === "session"))) {
            result.agentText = agentReceipt(wrapped);
        }
        const bytes = this.maxToolResultBytes === Infinity ? 0 : Buffer.byteLength(JSON.stringify(result));
        if (bytes <= this.maxToolResultBytes) {
            if (prompt && !isError)
                turn?.offered(prompt, result.agentText ?? content[1].text);
            return result;
        }
        // A commit may already be durable. Withhold the whole work surface, in
        // particular the handle, rather than dispatching a partial instruction.
        const receipt = isRecord(output.submission_receipt) ? output.submission_receipt : undefined;
        const failure = applyToolEnvelope({ error: "delivery_unavailable",
            errorMessage: "Result exceeds channel capacity. Inspect current status before resuming. Do not resubmit.",
            details: { bytes, limit: this.maxToolResultBytes, stage: "not_delivered",
                deliveryRef: output.deliveryRef, transactionId: receipt?.transaction_id,
                enteredHistory: receipt?.entered_history,
                dreamApplied: isRecord(output.dream) ? output.dream.applied : undefined,
                incoming: isRecord(output.incoming) ? output.incoming.status : undefined } });
        const blocked = { content: [{ type: "text", text: JSON.stringify(failure) }], isError: true };
        if (Buffer.byteLength(JSON.stringify(blocked)) > this.maxToolResultBytes)
            throw new JsonRpcError(-32603, "delivery_unavailable");
        return blocked;
    }
}
//# sourceMappingURL=server.js.map