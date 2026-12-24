/** Supervisor-only execution control. Never a model tool or a progress record. */
import { type HostControl, type HostInstance } from "../protocol.js";
export declare function hostInstance(v: unknown): v is HostInstance;
export declare function parseHostControl(v: unknown): HostControl;
export type HostTransition = {
    action: "prepare" | "activate" | "release";
    operationId: string;
    generation: number;
    cause?: HostControl["cause"];
    instance?: HostInstance;
    deliveryRef?: string;
    promptHash?: string;
};
export declare function parseTransition(v: Record<string, unknown>): HostTransition;
//# sourceMappingURL=host-control.d.ts.map