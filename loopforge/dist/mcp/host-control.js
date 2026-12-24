/** Supervisor-only execution control. Never a model tool or a progress record. */
import { isPromptContextReason } from "../protocol.js";
import { isRecord } from "../token-utils.js";
const causes = [
    "start", "resume", "lost", "agent_restart_held", "next_request", "successor", "redo",
];
const id = (v) => typeof v === "string" && /^[a-zA-Z0-9._:-]{1,256}$/.test(v);
const positive = (v) => Number.isSafeInteger(v) && Number(v) > 0;
export function hostInstance(v) {
    return isRecord(v) && Object.keys(v).length === 3 &&
        id(v.instanceId) && id(v.nativeId) && positive(v.pid);
}
export function parseHostControl(v) {
    if (!isRecord(v) || !id(v.operationId) || !positive(v.generation) ||
        !["freezing", "prepared", "active", "released"].includes(String(v.phase)) ||
        !causes.includes(v.cause) || !isPromptContextReason(v.originalReason) ||
        !id(v.heldId) || !id(v.transactionId) || !positive(v.attempt) ||
        !id(v.promptHash) || !id(v.deliveryRef) || !/^[a-f0-9]{64}$/.test(v.promptHash) ||
        !/^[a-f0-9]{64}$/.test(v.deliveryRef) ||
        (v.instance !== undefined && !hostInstance(v.instance)) ||
        (v.previous !== undefined && !hostInstance(v.previous)) ||
        (v.phase === "active" && !v.instance))
        throw new Error("Invalid host control record");
    return structuredClone(v);
}
export function parseTransition(v) {
    if (!id(v.operationId) || !Number.isSafeInteger(v.generation) || Number(v.generation) < 0 ||
        !(v.action === "prepare" ? causes.includes(v.cause) :
            v.action === "activate" ? hostInstance(v.instance) && id(v.deliveryRef) && id(v.promptHash)
                : v.action === "release"))
        throw new Error("Invalid host transition");
    return v;
}
//# sourceMappingURL=host-control.js.map