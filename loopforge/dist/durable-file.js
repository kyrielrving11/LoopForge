import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync, linkSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
export function syncDirectory(path) {
    if (process.platform === "win32")
        return;
    const fd = openSync(path, "r");
    try {
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    }
}
const BACKOFF_MS = process.platform === "win32" ? [9, 19, 37, 71, 137, 251] : [50, 50];
// Windows can round both the reader's poll and every backoff to the same
// timer tick. Pair each replacement attempt with one immediate retry so a
// short read can finish without waiting for the next shared wakeup.
const REPLACE_DELAYS_MS = process.platform === "win32"
    ? [0, ...BACKOFF_MS.flatMap(ms => [ms, 0])]
    : BACKOFF_MS;
/** Retry only publication, never replay the transaction after a directory sync failure. */
export function publishFile(temp, path, immutable = false) {
    const delays = immutable ? BACKOFF_MS : REPLACE_DELAYS_MS;
    for (let attempt = 0;; attempt++) {
        try {
            if (immutable)
                linkSync(temp, path);
            else
                renameSync(temp, path);
            break;
        }
        catch (error) {
            const delay = delays[attempt];
            const code = error.code;
            if (delay === undefined || !["EBUSY", "EPERM", "EACCES"].includes(code ?? ""))
                throw error;
            if (delay > 0)
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
        }
    }
    if (immutable)
        unlinkSync(temp);
    try {
        syncDirectory(dirname(path));
    }
    catch (error) {
        throw Object.assign(new Error("Published file requires reconciliation: " + path, { cause: error }), { code: "publication_uncertain" });
    }
}
export function atomicWriteFile(path, content, immutable = false) {
    mkdirSync(dirname(path), { recursive: true });
    const temp = path + ".tmp." + randomUUID().slice(0, 8);
    const fd = openSync(temp, "wx", 0o600);
    try {
        try {
            writeFileSync(fd, content);
            fsyncSync(fd);
        }
        finally {
            closeSync(fd);
        }
        publishFile(temp, path, immutable);
    }
    finally {
        rmSync(temp, { force: true });
    }
}
//# sourceMappingURL=durable-file.js.map