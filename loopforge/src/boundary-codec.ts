/** v4.1.0: the ONE durable-snapshot boundary codec.
 *
 * `encodeRoundTransactionSnapshot` puts every observed runtime Git boundary
 * into the content-addressed object store and replaces it with a schema-3
 * reference. It never mutates the input: the in-memory snapshot keeps its
 * fingerprints for the current request, while the durable document carries
 * only immutable refs.
 *
 * Objects are written BEFORE the referencing document. A put failure throws
 * and the caller must not write the document — there is no inline fallback.
 *
 * The module imports `RoundTransactionSnapshot` type-only, so the durable
 * store can use the codec without a runtime import cycle.
 */

import type { MachineObservation, WorkspaceBoundaryObject } from "./protocol.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
import {
  boundaryObjectFromCapture,
  isPersistedBoundaryData,
  runtimeFingerprintsOf,
} from "./workspace-boundary.js";

export type BoundaryPut = (object: WorkspaceBoundaryObject) => string;

export function encodeRoundTransactionSnapshot(
  snapshot: RoundTransactionSnapshot,
  put: BoundaryPut | undefined,
): RoundTransactionSnapshot {
  const encode = (
    observations: MachineObservation[] | undefined,
  ): MachineObservation[] | undefined => {
    if (!observations) return undefined;
    return observations.map((observation) => {
      if (observation.kind !== "git" || observation.status !== "observed") {
        return observation;
      }
      const fingerprints = runtimeFingerprintsOf(observation.data);
      if (!fingerprints) {
        // Already a persisted reference (lazy or explicitly encoded).
        if (isPersistedBoundaryData(observation.data) ||
            typeof observation.data.boundaryHash === "string") {
          return observation;
        }
        throw new Error(
          "A persisted Git observation must carry a boundary reference or an inline boundary",
        );
      }
      if (!put) {
        throw new Error(
          "A workspace boundary store is required to persist an observed Git boundary",
        );
      }
      const head = typeof observation.data.head === "string" &&
          observation.data.head.length > 0
        ? observation.data.head
        : undefined;
      const object = boundaryObjectFromCapture({ ...(head ? { head } : {}), fingerprints });
      const boundaryHash = put(object);
      const dirty = Array.isArray(observation.data.dirty)
        ? observation.data.dirty.filter((item): item is string => typeof item === "string")
        : [...observation.files];
      return {
        ...observation,
        data: {
          dirty,
          ...(head ? { head } : {}),
          coverage: "tracked_and_non_ignored_untracked",
          boundaryHash,
        },
      } as unknown as MachineObservation;
    });
  };
  return {
    ...snapshot,
    beforeEvidence: encode(snapshot.beforeEvidence) ?? [],
    ...(snapshot.afterEvidence !== undefined
      ? { afterEvidence: encode(snapshot.afterEvidence) }
      : {}),
  };
}
