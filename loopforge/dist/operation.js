import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile, } from "node:fs/promises";
import { dirname, join } from "node:path";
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
const WORKSPACE_LOCK_LEASE_MS = 30_000;
const WORKSPACE_LOCK_WAIT_MS = 30_000;
const WORKSPACE_LOCK_POLL_MS = 50;
const WORKSPACE_LOCK_HEARTBEAT_MS = 5_000;
async function sleep(ms) {
    await new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
function ownerAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error.code === "EPERM";
    }
}
class WorkspaceFileLease {
    path;
    owner;
    heartbeat;
    heartbeatWrite = Promise.resolve();
    constructor(path, owner) {
        this.path = path;
        this.owner = owner;
    }
    static async acquire(path, signal) {
        await mkdir(dirname(path), { recursive: true });
        const deadline = Date.now() + WORKSPACE_LOCK_WAIT_MS;
        const owner = {
            pid: process.pid,
            token: randomUUID(),
            expiresAt: Date.now() + WORKSPACE_LOCK_LEASE_MS,
        };
        for (;;) {
            if (signal?.aborted) {
                throw new OperationInterruptedError("aborted", "Workspace lock acquisition was aborted.");
            }
            const stagingPath = `${path}.new-${owner.token}`;
            try {
                await mkdir(stagingPath);
                try {
                    await writeFile(join(stagingPath, "owner.json"), JSON.stringify(owner), "utf8");
                    await rename(stagingPath, path);
                }
                catch (error) {
                    await rm(stagingPath, { recursive: true, force: true }).catch(() => { });
                    throw error;
                }
                const lease = new WorkspaceFileLease(path, owner);
                lease.startHeartbeat();
                return lease;
            }
            catch (error) {
                if (isWorkspaceLockConflict(error)) {
                    // The published directory always contains a complete owner record.
                    // An invalid/missing record therefore fails closed instead of being
                    // reclaimed based on a stale directory timestamp.
                }
                else {
                    throw error;
                }
                let current;
                try {
                    current = JSON.parse(await readFile(`${path}/owner.json`, "utf8"));
                }
                catch {
                    current = undefined;
                }
                if (isWorkspaceLockOwner(current) && current.expiresAt <= Date.now() &&
                    !ownerAlive(current.pid)) {
                    // The token names this exact dead generation. The destination is a
                    // persistent tombstone: a second contender holding the same stale
                    // snapshot cannot rename a newly published lock into its place.
                    const reapedPath = `${path}.reaped-${current.token}`;
                    try {
                        await rename(path, reapedPath);
                        continue;
                    }
                    catch {
                        // Another contender changed the lock generation. Re-read it.
                    }
                }
                if (Date.now() >= deadline) {
                    throw new Error("Workspace is locked by another LoopForge process.");
                }
                await sleep(WORKSPACE_LOCK_POLL_MS);
            }
        }
    }
    startHeartbeat() {
        this.heartbeat = setInterval(() => {
            this.heartbeatWrite = this.heartbeatWrite.then(async () => {
                this.owner.expiresAt = Date.now() + WORKSPACE_LOCK_LEASE_MS;
                await this.writeOwner();
            }).catch(() => { });
        }, WORKSPACE_LOCK_HEARTBEAT_MS);
        this.heartbeat.unref?.();
    }
    writeOwner() {
        const ownerPath = join(this.path, "owner.json");
        const tempPath = `${ownerPath}.next-${this.owner.token}-${randomUUID()}`;
        return (async () => {
            try {
                await writeFile(tempPath, JSON.stringify(this.owner), "utf8");
                await rename(tempPath, ownerPath);
            }
            finally {
                await rm(tempPath, { force: true }).catch(() => { });
            }
        })();
    }
    async release() {
        if (this.heartbeat)
            clearInterval(this.heartbeat);
        this.heartbeat = undefined;
        await this.heartbeatWrite;
        try {
            const current = JSON.parse(await readFile(join(this.path, "owner.json"), "utf8"));
            if (current.token !== this.owner.token)
                return;
        }
        catch {
            return;
        }
        await rm(this.path, { recursive: true, force: true }).catch(() => { });
    }
}
function isWorkspaceLockConflict(error) {
    const code = error.code;
    return code === "EEXIST" || code === "ENOTEMPTY" ||
        code === "EACCES" || code === "EPERM";
}
function isWorkspaceLockOwner(value) {
    return typeof value?.token === "string" &&
        typeof value.pid === "number" &&
        typeof value.expiresAt === "number";
}
/** A FIFO mutex with an optional filesystem lease. The local queue protects
 *  one process; the lease closes the same workspace boundary across MCP
 *  processes without becoming a source of loop history or progress. */
export class WorkspaceMutex {
    lockPath;
    local = new AsyncMutex();
    constructor(lockPath) {
        this.lockPath = lockPath;
    }
    static forStateDirectory(stateDir) {
        return new WorkspaceMutex(join(stateDir, "workspace.lock"));
    }
    async run(fn, signal) {
        return this.local.run(async () => {
            const lease = this.lockPath
                ? await WorkspaceFileLease.acquire(this.lockPath, signal)
                : undefined;
            try {
                if (signal?.aborted) {
                    throw new OperationInterruptedError("aborted", "Workspace operation was aborted.");
                }
                return await fn();
            }
            finally {
                await lease?.release();
            }
        });
    }
}
/** A tiny FIFO async mutex retained for non-filesystem test/runtime stores. */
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