import type { DeliveryPlan, HostControl } from "../protocol.js";
import type { McpSession } from "./round-lifecycle.js";
export interface LiveTurn {
    project(output: Record<string, unknown>): Record<string, unknown>;
    offered(prompt: string, metadata: string): void;
}
/** Only the last offered work version can be acknowledged, and only by
 * the private peer for this exact active instance. Never store tool text. */
export declare class WorkContinuity {
    private readonly offers;
    activate(session: McpSession, owner: HostControl): void;
    private current;
    /** Explanations expire with the live version. The Vault always describes
     * the full recovery artifact, including after a process change. */
    projection(session?: McpSession): DeliveryPlan | undefined;
    begin(session: McpSession, owner: HostControl, handle: unknown, receipt: unknown): LiveTurn | undefined;
}
//# sourceMappingURL=continuity.d.ts.map