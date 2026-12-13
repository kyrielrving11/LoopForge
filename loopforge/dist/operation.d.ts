/** Process-local operation control.
 *
 * These types are scheduling state, not durable facts: they exist only while
 * one MCP request is executing in this process. Nothing here is persisted, and
 * losing it must never change a committed round or a governance decision.
 */
/** Thrown when the control lane (pause/stop/lease loss/shutdown) supersedes an
 *  in-flight operation. It is an in-process sentinel: no consumer may persist
 *  it or map it onto a committed fact. */
export declare class OperationInterruptedError extends Error {
    readonly reason: "aborted" | "superseded" | "status" | "registry" | "lease" | "terminal" | "closing";
    readonly code = "operation_interrupted";
    constructor(reason: "aborted" | "superseded" | "status" | "registry" | "lease" | "terminal" | "closing", message?: string);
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
/** A FIFO mutex with an optional filesystem lease. The local queue protects
 *  one process; the lease closes the same workspace boundary across MCP
 *  processes without becoming a source of loop history or progress. */
export declare class WorkspaceMutex {
    private readonly lockPath?;
    private readonly local;
    constructor(lockPath?: string | undefined);
    static forStateDirectory(stateDir: string): WorkspaceMutex;
    run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}
/** A tiny FIFO async mutex retained for non-filesystem test/runtime stores. */
export declare class AsyncMutex {
    private tail;
    run<T>(fn: () => Promise<T>): Promise<T>;
}
//# sourceMappingURL=operation.d.ts.map