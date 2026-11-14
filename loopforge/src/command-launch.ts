/** Static, execution-free command launch diagnosis for `loopforge doctor`.
 *
 *  The runtime spawns evidence commands with `shell: false`. On Windows a
 *  bare `npm` resolves to `npm.cmd`, which `spawn` cannot launch without a
 *  shell (ENOENT/EINVAL). Doctor reports that fact up front; it never executes
 *  the command and never changes the runtime launch path.
 */

import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, extname, isAbsolute, join, resolve } from "node:path";

export type CommandLaunchReason =
  | "not_found"
  | "windows_batch_requires_shell"
  | "not_executable"
  | null;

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

function isBatchShim(path: string, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return false;
  const ext = extname(path).toLowerCase();
  return ext === ".cmd" || ext === ".bat";
}

function canExecute(path: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return true;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve an executable exactly as the operator would understand it, without
 *  running it. Relative paths resolve from `cwd`; bare names use PATH and, on
 *  Windows, PATHEXT. */
export function resolveCommandLaunch(
  executable: string,
  input: CommandLaunchInput,
): CommandLaunchResolution {
  const name = executable.trim();
  if (!name) {
    return { resolvedPath: null, launchable: false, reason: "not_found" };
  }
  const hasSeparator = name.includes("/") || name.includes("\\");
  if (hasSeparator) {
    const resolvedPath = isAbsolute(name) ? name : resolve(input.cwd, name);
    if (!existsSync(resolvedPath) || !statSync(resolvedPath).isFile()) {
      return { resolvedPath: null, launchable: false, reason: "not_found" };
    }
    if (isBatchShim(resolvedPath, input.platform)) {
      return {
        resolvedPath,
        launchable: false,
        reason: "windows_batch_requires_shell",
      };
    }
    if (!canExecute(resolvedPath, input.platform)) {
      return { resolvedPath, launchable: false, reason: "not_executable" };
    }
    return { resolvedPath, launchable: true, reason: null };
  }

  const pathEntries = (input.env.PATH ?? "")
    .split(input.platform === "win32" ? ";" : delimiter)
    .filter((entry) => entry.length > 0);
  const extensions = input.platform === "win32"
    ? (input.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean)
    : [""];
  const nameHasExt = extname(name).length > 0;
  for (const dir of pathEntries) {
    const candidates = nameHasExt
      ? [name]
      : extensions.map((ext) => `${name}${ext}`);
    for (const candidate of candidates) {
      const resolvedPath = join(dir, candidate);
      if (!existsSync(resolvedPath) || !statSync(resolvedPath).isFile()) continue;
      if (isBatchShim(resolvedPath, input.platform)) {
        return {
          resolvedPath,
          launchable: false,
          reason: "windows_batch_requires_shell",
        };
      }
      if (!canExecute(resolvedPath, input.platform)) {
        return { resolvedPath, launchable: false, reason: "not_executable" };
      }
      return { resolvedPath, launchable: true, reason: null };
    }
  }
  return { resolvedPath: null, launchable: false, reason: "not_found" };
}
