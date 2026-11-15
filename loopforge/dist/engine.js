/** LoopForge-loop_compile — Engine (compile façade).
 *
 * The engine loads committed history and delegates to the pure compiler. It
 * no longer writes round history; the round transaction coordinator owns the
 * one durable write path.
 */
import { getPolicy } from "./policy.js";
import { FileLoopStore } from "./loop-store.js";
import { AgentStatus, makeLoopCompileResponse, } from "./protocol.js";
import { compileLoop } from "./loop-compiler.js";
import { loadCommittedHistory } from "./history.js";
// ── Re-export self-evaluation utilities (moved to self-eval.ts) ──────────
export { parseExecutionReport, parseWorkerResults, buildSelfEvaluation, } from "./self-eval.js";
// ═══════════════════════════════════════════════════════════════════════════
// LoopForgeEngine
// ═══════════════════════════════════════════════════════════════════════════
export class LoopForgeEngine {
    store = null;
    constructor(store) {
        this.store = store ?? null;
    }
    resolveStore() {
        if (this.store === null) {
            this.store = new FileLoopStore(getPolicy().backend.root_dir);
        }
        return this.store;
    }
    /** Public accessor for the loop store — used by the round transaction
     *  coordinator and round driver. */
    getStore() {
        return this.resolveStore();
    }
    // ═══════════════════════════════════════════════════════════════════════
    // Loop Compile (public, primary)
    // ═══════════════════════════════════════════════════════════════════════
    invokeLoopCompile(request, options = {}) {
        try {
            let context = null;
            let history = options.history;
            if (request.loop_id && !history) {
                history = loadCommittedHistory(this.resolveStore(), request.loop_id);
            }
            if (history)
                context = { results: history.entries };
            return compileLoop(request, context, options, history);
        }
        catch (exc) {
            // Projection-coverage and operator-acceptance integrity defects are
            // FAIL CLOSED signals, not compile failures. Rethrow so the MCP
            // boundary surfaces their stable codes.
            const code = exc?.code;
            if (code === "projection_incomplete" ||
                code === "operator_acceptance_conflict" ||
                code === "legacy_history") {
                throw exc;
            }
            return makeLoopCompileResponse({
                status: AgentStatus.ERROR,
                prompt: "",
                error: `loop_compile failed: ${exc}`,
            });
        }
    }
}
// ═══════════════════════════════════════════════════════════════════════════
// Factory
// ═══════════════════════════════════════════════════════════════════════════
export function createEngine(store) {
    return new LoopForgeEngine(store);
}
//# sourceMappingURL=engine.js.map