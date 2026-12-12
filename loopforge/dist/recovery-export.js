import { existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, lstatSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep, isAbsolute } from "node:path";
import { digest, readIndex } from "./git-index.js";
import { FileWorkspaceCheckpointStore } from "./workspace-checkpoint.js";
import { loadCommittedHistory } from "./history.js";
import { validateLoopId } from "./policy.js";
function inside(parent, path) {
    const rel = relative(parent, path);
    return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}
/** Only an existing committed directive can expose a backup. Never install it in a repository. */
export function exportRecovery(store, loopId, transaction, output) {
    validateLoopId(loopId);
    const directive = loadCommittedHistory(store, loopId).views
        .find(v => v.recovery?.transaction_id === transaction)?.recovery;
    if (!directive?.backup)
        throw new Error("No committed backup for this transaction");
    const files = new FileWorkspaceCheckpointStore(store.loopDir(loopId), loopId);
    const manifest = files.readManifest(directive.backup.checkpointId);
    if (!manifest || manifest.contentHash !== directive.backup.contentHash)
        throw new Error("Invalid backup manifest");
    const boundary = files.readBoundary(manifest.boundaryHash);
    const index = readIndex(files.loopDir, manifest.indexHash);
    const root = resolve(output);
    const existing = existsSync(root);
    if (existing && (!lstatSync(root).isDirectory() || readdirSync(root).length))
        throw new Error("Expected empty output directory");
    let parent = existing ? root : dirname(root);
    while (!existsSync(parent))
        parent = dirname(parent);
    const actual = resolve(realpathSync(parent), relative(parent, root));
    if (inside(realpathSync(process.cwd()), actual) || inside(realpathSync(store.root), actual))
        throw new Error("Output must be outside the workspace and store");
    const items = [];
    function add(tree, path, hash, mode) {
        if (!/^[a-f0-9]{64}$/.test(hash) || /[\\:\0]/.test(path) ||
            path.split("/").some(part => !part || /^(\.|\.\.|\.git)$/i.test(part)))
            throw new Error("Invalid backup path or digest");
        const file = join(root, tree, path);
        if (digest(readFileSync(files.blobPath(hash))) !== hash)
            throw new Error("Corrupt backup: " + path);
        items.push({ file, hash, mode });
    }
    for (const [path, fp] of boundary.fingerprints) {
        if (fp === "missing" || fp.startsWith("dir:"))
            continue;
        const [mode, hash] = fp.split(":");
        add("worktree", path, hash, Number(mode) || 0o600);
    }
    for (const entry of index.entries)
        add("index", entry.path, entry.blob, parseInt(entry.mode, 8));
    for (const tree of ["worktree", "index"])
        mkdirSync(join(root, tree), { recursive: true });
    for (const item of items) {
        mkdirSync(dirname(item.file), { recursive: true });
        const data = readFileSync(files.blobPath(item.hash));
        if (digest(data) !== item.hash)
            throw new Error("Backup changed during export");
        writeFileSync(item.file, data, { flag: "wx", mode: item.mode & 0o777 });
    }
    writeFileSync(join(root, "recovery.json"), JSON.stringify({ transaction, manifest, boundary, index }, null, 2), { flag: "wx" });
    writeFileSync(join(root, "README.md"), [
        "# Recovery export", "", "Review recovery.json before copying files into a separate checkout.",
        "index/ contains staged bytes. worktree/ contains working files. Compare both before staging.",
        "Symlinks are inert text files containing their targets. Recreate only after review.",
        "Missing paths are listed in recovery.json. Ignored files and submodule contents are outside coverage.",
    ].join("\n"), { flag: "wx" });
    return { output: root, transaction, files: items.length };
}
//# sourceMappingURL=recovery-export.js.map