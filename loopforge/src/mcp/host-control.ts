/** Supervisor-only execution control. Never a model tool or a progress record. */
import { isPromptContextReason, type HostControl, type HostInstance } from "../protocol.js";
import { isRecord } from "../token-utils.js";

const causes: HostControl["cause"][] = [
  "start", "resume", "lost", "agent_restart_held", "next_request", "successor", "redo",
];
const id = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9._:-]{1,256}$/.test(v);
const positive = (v: unknown) => Number.isSafeInteger(v) && Number(v) > 0;

export function hostInstance(v: unknown): v is HostInstance {
  return isRecord(v) && Object.keys(v).length === 3 &&
    id(v.instanceId) && id(v.nativeId) && positive(v.pid);
}

export function parseHostControl(v: unknown): HostControl {
  if (!isRecord(v) || !id(v.operationId) || !positive(v.generation) ||
      !["freezing", "prepared", "active", "released"].includes(String(v.phase)) ||
      !causes.includes(v.cause as HostControl["cause"]) || !isPromptContextReason(v.originalReason) ||
      !id(v.heldId) || !id(v.transactionId) || !positive(v.attempt) ||
      !id(v.promptHash) || !id(v.deliveryRef) || !/^[a-f0-9]{64}$/.test(v.promptHash) ||
      !/^[a-f0-9]{64}$/.test(v.deliveryRef) ||
      (v.instance !== undefined && !hostInstance(v.instance)) ||
      (v.previous !== undefined && !hostInstance(v.previous)) ||
      (v.phase === "active" && !v.instance)) throw new Error("Invalid host control record");
  return structuredClone(v) as unknown as HostControl;
}

export type HostTransition = {
  action: "prepare" | "activate" | "release";
  operationId: string;
  generation: number;
  cause?: HostControl["cause"];
  instance?: HostInstance;
  deliveryRef?: string;
  promptHash?: string;
};

export function parseTransition(v: Record<string, unknown>): HostTransition {
  if (!id(v.operationId) || !Number.isSafeInteger(v.generation) || Number(v.generation) < 0 ||
      !(v.action === "prepare" ? causes.includes(v.cause as HostControl["cause"]) :
        v.action === "activate" ? hostInstance(v.instance) && id(v.deliveryRef) && id(v.promptHash)
          : v.action === "release")) throw new Error("Invalid host transition");
  return v as unknown as HostTransition;
}
