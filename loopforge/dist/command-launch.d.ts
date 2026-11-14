/** Static, execution-free command launch diagnosis for `loopforge doctor`.
 *
 *  The runtime spawns evidence commands with `shell: false`. On Windows a
 *  bare `npm` resolves to `npm.cmd`, which `spawn` cannot launch without a
 *  shell (ENOENT/EINVAL). Doctor reports that fact up front; it never executes
 *  the command and never changes the runtime launch path.
 */
export type CommandLaunchReason = "not_found" | "windows_batch_requires_shell" | "not_executable" | null;
export interface CommandLaunchResolution {
    resolvedPath: string | null;
    launchable: boolean;
    reason: CommandLaunchReason;
}
export interface CommandLaunchInput {
    cwd: string;
    env: NodeJS.ProcessEnv;
    platform: NodeJS.Platform;
}
/** Resolve an executable exactly as the operator would understand it, without
 *  running it. Relative paths resolve from `cwd`; bare names use PATH and, on
 *  Windows, PATHEXT. */
export declare function resolveCommandLaunch(executable: string, input: CommandLaunchInput): CommandLaunchResolution;
//# sourceMappingURL=command-launch.d.ts.map