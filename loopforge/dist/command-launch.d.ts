/** Shell-free command launch resolution shared by runtime and `loopforge doctor`.
 *
 *  Windows npm/npx batch shims resolve to their Node CLI entry points. Other
 *  batch shims remain unsupported because executing them requires a shell.
 */
export type CommandLaunchReason = "not_found" | "windows_batch_requires_shell" | "not_executable" | null;
export interface CommandLaunchResolution {
    resolvedPath: string | null;
    launchable: boolean;
    reason: CommandLaunchReason;
    runtimeExecutable?: string;
    runtimeArgsPrefix?: string[];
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