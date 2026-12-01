/** v4.1.4: the ONE evidence-posture derivation — pure observations.
 *
 *  The posture records what the machine observed in a round. It is not a
 *  task-success verdict, a coverage judgment, an acceptance label or a gate
 *  input: there is no `status`, no machine success or failure conclusion and
 *  no finding list. Command results, exit codes, entrypoint changes, the Git
 *  workspace delta and inter-round drift are facts.
 *
 *  The coordinator calls `deriveEvidencePosture` exactly once per round
 *  (before the transaction is committed), persists the result inside that
 *  transaction, and every read surface consumes the persisted copy. The raw
 *  observations remain the underlying facts — the posture is a compact
 *  projection of the same transaction, not a second store.
 */
import type { EvidencePosture, InterRoundDrift, MachineObservation, ObservationStatus } from "./protocol.js";
import type { ObservationDelta } from "./evidence-provider.js";
/** Fixed, code-level display caps. They are never policy. */
export declare const EVIDENCE_POSTURE_CAPS: {
    readonly providers: 16;
    readonly commands: 16;
};
/** The empty posture of a rollback directive: abandoning a branch makes no
 *  success claim and produces no evidence, so nothing is fabricated. */
export declare function rollbackEvidencePosture(round: number): EvidencePosture;
export interface EvidencePostureInput {
    round: number;
    kind: "evaluation" | "rollback";
    afterEvidence: ReadonlyArray<MachineObservation>;
    evidenceDeltas: ReadonlyArray<ObservationDelta>;
    /** Entrypoints whose current content differs from the round-start trust
     *  baseline. */
    entrypointDrift?: ReadonlySet<string>;
    /** Whether a round-start baseline exists for this round. */
    entrypointBaselineAvailable?: boolean;
    /** v4.0.9: the previous after-boundary vs this round's before-boundary. */
    interRoundDrift: InterRoundDrift;
}
/** Derive the ONE evidence posture of a round. Pure, deterministic and
 *  independent of any current policy. */
export declare function deriveEvidencePosture(input: EvidencePostureInput): EvidencePosture;
/** Whether an observation status leaves the boundary undetermined. Recorded
 *  as a fact everywhere; never treated as a pass. */
export declare function isIndeterminateStatus(status: ObservationStatus): boolean;
//# sourceMappingURL=evidence-posture.d.ts.map