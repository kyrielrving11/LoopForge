/** LoopForge MCP — Tool definitions and handlers.
 *
 * loopforge_status handles all reads, including history and static help.
 * Each handler receives SessionManager + parsed input, returns the output object.
 */
import type { SessionManager } from "./session.js";
import { type TrustedInput } from "../protocol.js";
/** The closed argument set for `loopforge_start`.
 *
 *  The handler's unknown-argument guard reads this list; `schema-sync.test`
 *  asserts that the advertised tool schema exposes exactly the same keys. A
 *  field removed from the protocol (for example `domain` in 4.0.1) must not
 *  survive in only one of them: the schema says what clients may send, and
 *  the guard makes a stale caller fail loudly instead of silently dropping
 *  the field. */
export declare const START_INPUT_KEYS: readonly ["task", "loopId", "constraints", "criteria", "criterionBindings"];
export declare const HISTORY_SELECTORS: readonly ["timeline", "compare"];
export declare const DIAGNOSTIC_VIEWS: readonly string[];
type JsonSchema = Record<string, unknown>;
export declare const TOOL_OUTPUT_SCHEMAS: Record<string, JsonSchema>;
/** MCP tool contracts include the model-visible input and structured output
 *  schemas. The dispatch layer is separate and never published. */
export declare const TOOL_SCHEMAS: ({
    inputSchema: JsonSchema;
    outputSchema: JsonSchema;
    name: string;
    description: string;
} | {
    inputSchema: JsonSchema;
    outputSchema: JsonSchema;
    name: string;
    description: string;
} | {
    inputSchema: JsonSchema;
    outputSchema: JsonSchema;
    name: string;
    description: string;
} | {
    inputSchema: JsonSchema;
    outputSchema: JsonSchema;
    name: string;
    description: string;
} | {
    inputSchema: JsonSchema;
    outputSchema: JsonSchema;
    name: string;
    description: string;
} | {
    inputSchema: JsonSchema;
    outputSchema: JsonSchema;
    name: string;
    description: string;
} | {
    inputSchema: JsonSchema;
    outputSchema: JsonSchema;
    name: string;
    description: string;
} | {
    inputSchema: JsonSchema;
    outputSchema: JsonSchema;
    name: string;
    description: string;
} | {
    inputSchema: JsonSchema;
    outputSchema: JsonSchema;
    name: string;
    description: string;
})[];
export declare const HOSTED_TOOL_SCHEMAS: ({
    inputSchema: JsonSchema;
    outputSchema: JsonSchema;
    name: string;
    description: string;
} | {
    name: string;
    description: string;
    inputSchema: JsonSchema;
})[];
export declare class ToolInputValidationError extends Error {
    constructor(message: string);
}
/** Validate a server dispatch against the separate admissibility schema.
 *  The advertised schema is never used here: for loopforge_next the evaluation
 *  and recovery payloads are stubbed, so every inner defect reaches the
 *  runtime and is answered with the retryable evaluation_invalid /
 *  recovery_invalid envelope. The outer call, handle and scalar arguments stay
 *  strict. */
export declare function validateToolDispatchInput(name: string, input: Record<string, unknown>): void;
/** Validate a handler's output against the tool's declared output schema.
 *  v2.14: the schemas were advertised in tools/list but never enforced —
 *  a mismatched output silently violated the declared contract. Throws
 *  ToolInputValidationError on mismatch. */
export declare function validateToolOutput(name: string, output: Record<string, unknown>): void;
export type ToolHandler = (mgr: SessionManager, input: Record<string, unknown>) => Promise<Record<string, unknown>>;
export declare function startTool(mgr: SessionManager, input: Record<string, unknown>, first?: TrustedInput): Promise<Record<string, unknown>>;
export declare const TOOL_HANDLERS: Record<string, ToolHandler>;
export {};
//# sourceMappingURL=tools.d.ts.map