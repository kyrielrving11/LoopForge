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
/** Retry only publication, never replay the transaction after a directory sync failure. */
export function publishFile(temp, path, immutable = false) {
    for (let attempt = 0;; attempt++) {
        try {
            if (immutable)
                linkSync(temp, path);
            else
                renameSync(temp, path);
            break;
        }
        catch (error) {
            if (attempt >= 2 || !["EBUSY", "EPERM", "EACCES"].includes(error.code ?? ""))
                throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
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