import type { PromptArtifact } from "./protocol.js";
/** Both inputs are canonical artifacts. The caller has checked the actual
 * preceding delivery (including any earlier projection) and live owner.
 * A previously displayed pointer alone cannot stand in for a new body. */
export declare function continuationPrompt(previous: PromptArtifact, baseDeliveryRef: string, current: PromptArtifact): PromptArtifact | undefined;
//# sourceMappingURL=continuation.d.ts.map