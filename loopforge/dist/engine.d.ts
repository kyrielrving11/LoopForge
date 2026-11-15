/** LoopForge-loop_compile — Engine (compile façade).
 *
 * The engine loads committed history and delegates to the pure compiler. It
 * no longer writes round history; the round transaction coordinator owns the
 * one durable write path.
 */
import type { LoopStore } from "./loop-store.js";
import { type LoopCompileRequest, type LoopCompileResponse, type OperatorAcceptance } from "./protocol.js";
import { type CommittedHistory } from "./history.js";
export { parseExecutionReport, parseWorkerResults, buildSelfEvaluation, } from "./self-eval.js";
export declare class LoopForgeEngine {
    private store;
    constructor(store?: LoopStore);
    private resolveStore;
    /** Public accessor for the loop store — used by the round transaction
     *  coordinator and round driver. */
    getStore(): LoopStore;
    invokeLoopCompile(request: LoopCompileRequest, options?: {
        operatorAcceptance?: OperatorAcceptance;
        /** v4.1.0: the request's ONE committed-history snapshot. Library and
         *  CLI callers may omit it; the engine then performs its own single
         *  read. An MCP mutation always supplies it so the round pipeline does
         *  not re-scan the Vault between validation, commit and compile. */
        history?: CommittedHistory;
    }): LoopCompileResponse;
}
export declare function createEngine(store?: LoopStore): LoopForgeEngine;
//# sourceMappingURL=engine.d.ts.map