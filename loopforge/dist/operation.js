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
    reason;
    code = "operation_interrupted";
    constructor(reason, message = "The operation was interrupted") {
        super(message);
        this.reason = reason;
        this.name = "OperationInterruptedError";
    }
}
/** A tiny FIFO async mutex. The runtime has exactly ONE workspace
 *  (`process.cwd()`), so evidence collection, checkpoint capture and restore
 *  must not interleave between loops even though their round state is
 *  independent. Acquisition order is always loop queue → workspace mutex. */
export class AsyncMutex {
    tail = Promise.resolve();
    async run(fn) {
        const previous = this.tail;
        let release;
        const gate = new Promise((resolveGate) => {
            release = resolveGate;
        });
        this.tail = previous.then(() => gate);
        await previous;
        try {
            return await fn();
        }
        finally {
            release();
        }
    }
}
//# sourceMappingURL=operation.js.map