/** Process-local operation control.
 *
 * These types are scheduling state, not durable facts: they exist only while
 * one MCP request is executing in this process. Nothing here is persisted, and
 * losing it must never change a committed round or a governance decision.
 */

/** Thrown when the control lane (pause/stop/lease loss/shutdown) supersedes an
 *  in-flight operation. It is an in-process sentinel: no consumer may persist
 *  it or map it onto a committed fact. */
export class OperationInterruptedError extends Error {
  readonly code = "operation_interrupted";

  constructor(
    readonly reason:
      | "aborted"
      | "superseded"
      | "status"
      | "registry"
      | "lease"
      | "terminal"
      | "closing",
    message = "The operation was interrupted",
  ) {
    super(message);
    this.name = "OperationInterruptedError";
  }
}

/** The hooks an in-flight mutation shares with the round driver and the
 *  workspace restore. `guard` is synchronous: it is evaluated immediately
 *  before a write so no other request can interleave between the check and
 *  the commit. */
export interface OperationHooks {
  /** Aborted when the control lane supersedes this operation (or on shutdown).
   *  Providers forward it to child processes and Git commands. */
  readonly signal: AbortSignal;
  /** Throws OperationInterruptedError unless this operation may still write. */
  guard(): void;
  /** Serializes workspace-mutating/observing phases (evidence capture,
   *  checkpoint capture, restore) across every loop in this process. */
  withWorkspace<T>(fn: () => Promise<T>): Promise<T>;
}

/** A tiny FIFO async mutex. The runtime has exactly ONE workspace
 *  (`process.cwd()`), so evidence collection, checkpoint capture and restore
 *  must not interleave between loops even though their round state is
 *  independent. Acquisition order is always loop queue → workspace mutex. */
export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    this.tail = previous.then(() => gate);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
