/** Workspace containment — the single lexical + realpath boundary check.
 *
 * Every path that must stay inside the loop workspace (the state-file
 * directory, evidence command cwds and entrypoint files, CLI targets)
 * used to carry its own copy of the double check — four implementations
 * whose semantics drifted (whether absent paths are allowed, whether the
 * symlink-resolved path is returned). Containment is a trust boundary
 * (it gates command execution and file writes), so drift there is a
 * vulnerability window, not a style issue. This module is the one copy.
 *
 * Zero internal dependencies — safe to import from policy, the evidence
 * providers, and the CLI alike.
 */
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
/** Compare already normalized paths, including the directory itself. */
export function containsPath(root, target) {
    const rel = relative(root, target);
    return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}
/** Resolve links even when only the parent of a new destination exists. */
export function resolveDestination(target) {
    const absolute = resolve(target);
    let ancestor = absolute;
    while (!existsSync(ancestor)) {
        const parent = resolve(ancestor, "..");
        if (parent === ancestor)
            throw new Error("No existing ancestor for " + absolute);
        ancestor = parent;
    }
    return resolve(realpathSync(ancestor), relative(ancestor, absolute));
}
/** Resolve `target` against the workspace with a double containment check:
 *  a lexical check first, then a realpath check. The realpath half walks up
 *  to the nearest EXISTING ancestor before resolving, so a not-yet-created
 *  child of a symlinked directory (a first-run state directory) is still
 *  checked for escape instead of silently trusting the symlink.
 *
 *  Returns the projected destination under the resolved ancestor.
 *
 *  Throws when either the lexical or the resolved path leaves the
 *  workspace. The workspace itself is realpath'd first, so callers may pass
 *  the process cwd without pre-resolving it.
 */
export function containInWorkspace(workspace, target) {
    const realWorkspace = realpathSync(workspace);
    const lexical = resolve(realWorkspace, target);
    if (!containsPath(realWorkspace, lexical))
        throw new Error("path leaves the workspace");
    const projected = resolveDestination(lexical);
    if (!containsPath(realWorkspace, projected))
        throw new Error("path resolves outside the workspace");
    return projected;
}
//# sourceMappingURL=workspace.js.map