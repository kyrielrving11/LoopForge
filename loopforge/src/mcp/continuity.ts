/** Private, process-local transport evidence. No tool argument, durable
 * opening acknowledgement or successful write proves host retention. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { continuationPrompt } from "../continuation.js";
import { verifiedDelivery } from "../context-delivery.js";
import type { DeliveryPlan, HostControl } from "../protocol.js";
import type { McpSession } from "./round-lifecycle.js";
import { heldPromptSnapshot, makeSubmissionHandle } from "./submission-handle.js";

interface Offer {
  owner: HostControl;
  branch: string;
  transaction: string;
  fullRef: string;
  receipt: string;
  projection?: DeliveryPlan;
}

export interface LiveTurn {
  project(output: Record<string, unknown>): Record<string, unknown>;
  offered(prompt: string, metadata: string): void;
}

/** Only the last offered work version can be acknowledged, and only by
 * the private peer for this exact active instance. Never store tool text. */
export class WorkContinuity {
  private readonly offers = new WeakMap<McpSession, Offer>();

  activate(session: McpSession, owner: HostControl) {
    const held = heldPromptSnapshot(session);
    const artifact = held?.promptArtifact;
    const plan = verifiedDelivery(artifact ?? undefined);
    if (!held || !artifact || !plan || owner.phase !== "active" ||
        owner.transactionId !== held.transactionId || owner.heldId !== held.sources.heldId ||
        owner.deliveryRef !== plan.deliveryRef || owner.promptHash !== artifact.promptHash) return;
    this.offers.set(session, { owner, branch: held.branchId, transaction: held.transactionId,
      fullRef: plan.deliveryRef, receipt: artifact.promptHash });
  }

  private current(session: McpSession) {
    const offer = this.offers.get(session);
    const held = heldPromptSnapshot(session);
    if (offer && held && session.status === "running" && held.branchId === offer.branch &&
        held.transactionId === offer.transaction && isDeepStrictEqual(offer.owner, session.hostControl) &&
        held.promptArtifact?.delivery?.deliveryRef === offer.fullRef) return offer;
    return undefined;
  }

  /** Explanations expire with the live version. The Vault always describes
   * the full recovery artifact, including after a process change. */
  projection(session?: McpSession) {
    return session && this.current(session)?.projection;
  }

  begin(session: McpSession, owner: HostControl, handle: unknown, receipt: unknown): LiveTurn | undefined {
    const held = heldPromptSnapshot(session);
    const previous = held?.promptArtifact;
    if (owner.phase !== "active" || !isDeepStrictEqual(session.hostControl, owner) ||
        !held || !previous || session.status !== "running" ||
        !isDeepStrictEqual(handle, makeSubmissionHandle(session))) return;
    const offer = this.current(session);
    const base = offer && receipt === offer.receipt ? offer.projection?.deliveryRef ?? offer.fullRef : undefined;
    let candidate: Omit<Offer, "receipt"> | undefined;
    return {
      project(output) {
        const next = heldPromptSnapshot(session);
        const artifact = next?.promptArtifact;
        const plan = verifiedDelivery(artifact ?? undefined);
        if (!next || !artifact || !plan || !output.submission_receipt || output.error ||
            !isDeepStrictEqual(session.hostControl, owner) || next.branchId !== held.branchId ||
            next.transactionId === held.transactionId || !isDeepStrictEqual(output.submissionHandle, makeSubmissionHandle(session)) ||
            output.prompt !== artifact.renderedPrompt || output.deliveryRef !== plan.deliveryRef ||
            artifact.level === "l2" || session.status !== "running") return output;
        const delta = base ? continuationPrompt(previous, base, artifact) : undefined;
        candidate = { owner, branch: next.branchId, transaction: next.transactionId,
          fullRef: plan.deliveryRef, ...(delta ? { projection: delta.delivery } : {}) };
        return delta ? { ...output, prompt: delta.renderedPrompt, deliveryRef: delta.delivery!.deliveryRef } : output;
      },
      offered: (prompt, metadata) => {
        if (!candidate) return;
        // Bind both exact MCP text blocks, including the new handle. This
        // records an offer only. A subsequent native receipt must match.
        const receipt = createHash("sha256").update(JSON.stringify([prompt, metadata])).digest("hex");
        this.offers.set(session, { ...candidate, receipt });
      },
    };
  }
}
