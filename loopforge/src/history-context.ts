/** v4.1.0: one request's committed-history snapshot.
 *
 * A HistoryContext is a derived, non-persisted view: the committed round and
 * governance documents remain the only factual source. It exists so a request
 * performs ONE full `listEntries` read plus ONE decode, instead of every read
 * surface and every compile stage scanning the Vault again.
 *
 * The phase brand is a type-level guard: a pre-write context may feed
 * validation and guidance, but only a refreshed post-write context may build a
 * receipt, a retry prompt or a next-round compile. Misusing a stale snapshot
 * is therefore a compile error rather than a silent stale projection.
 */

import type { CommittedHistory } from "./history.js";
import { loadCommittedHistory } from "./history.js";
import type { LoopStore } from "./loop-store.js";

export type HistoryPhase = "request" | "post_write";

declare const historyPhaseBrand: unique symbol;

export interface HistoryContext<P extends HistoryPhase = HistoryPhase> {
  /** Type-level phase discriminator (never present at runtime). */
  readonly [historyPhaseBrand]: P;
  readonly phase: P;
  readonly loopId: string;
  /** The ONE decoded history snapshot for this phase of the request. */
  readonly history: CommittedHistory;
  /** Cheap identity used to prove a refresh changed something. */
  readonly revision: string;
}

export type RequestHistoryContext = HistoryContext<"request">;
export type PostWriteHistoryContext = HistoryContext<"post_write">;

/** Stable revision of the committed facts a context was built from. It names
 *  the entry count plus the last round and governance identities, so an
 *  append (round, directive or governance event) always changes it. */
export function historyRevision(history: CommittedHistory): string {
  const lastRound = history.views.at(-1);
  const lastEvent = history.governanceEvents.at(-1);
  return [
    history.entries.length,
    lastRound?.transactionId ?? lastRound?.roundId ?? "",
    lastRound?.round ?? "",
    lastEvent?.eventId ?? "",
    lastEvent?.eventSequence ?? "",
    history.legacyRounds.length,
  ].join(":");
}

function makeContext<P extends HistoryPhase>(
  phase: P,
  loopId: string,
  history: CommittedHistory,
): HistoryContext<P> {
  return {
    phase,
    loopId,
    history,
    revision: historyRevision(history),
  } as HistoryContext<P>;
}

/** The request-phase load: exactly one `listEntries` + one decode. */
export function loadHistoryContext(
  store: LoopStore,
  loopId: string,
  opts: { verify?: boolean } = {},
): RequestHistoryContext {
  return makeContext("request", loopId, loadCommittedHistory(store, loopId, opts));
}

/** The ONE post-write load. Callers must use the returned context for every
 *  projection built from the write (receipt, guidance, retry/next compile). */
export function refreshHistoryContext(
  store: LoopStore,
  previous: HistoryContext,
  opts: { verify?: boolean } = {},
): PostWriteHistoryContext {
  return makeContext(
    "post_write",
    previous.loopId,
    loadCommittedHistory(store, previous.loopId, opts),
  );
}

/** Mark an already-loaded context whose committed facts include the write a
 *  consumer reports. The one use is a directive that committed in an EARLIER
 *  request and is being completed now: no write in this call can change the
 *  receipt facts. Never use this to bypass a same-call refresh. */
export function committedHistoryContext(
  context: HistoryContext,
): PostWriteHistoryContext {
  return context as PostWriteHistoryContext;
}
