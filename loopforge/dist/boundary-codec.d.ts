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
import type { WorkspaceBoundaryObject } from "./protocol.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";
export type BoundaryPut = (object: WorkspaceBoundaryObject) => string;
export declare function encodeRoundTransactionSnapshot(snapshot: RoundTransactionSnapshot, put: BoundaryPut | undefined): RoundTransactionSnapshot;
//# sourceMappingURL=boundary-codec.d.ts.map