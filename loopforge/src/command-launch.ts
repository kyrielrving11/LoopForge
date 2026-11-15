/** Shell-free command launch resolution shared by runtime and `loopforge doctor`.
 *
 *  Windows npm/npx batch shims resolve to their Node CLI entry points. Other
 *  batch shims remain unsupported because executing them requires a shell.
 */

import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";

export type CommandLaunchReason =
  | "not_found"
  | "windows_batch_requires_shell"
  | "not_executable"
  | null;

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

function resolveBatchShim(path: string): CommandLaunchResolution {
  const shim = path.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  const cliName = shim === "npm.cmd" ? "npm-cli.js"
    : shim === "npx.cmd" ? "npx-cli.js"
    : null;
  if (!cliName) {
    return {
      resolvedPath: path,
      launchable: false,
      reason: "windows_batch_requires_shell",
    };
  }

  let directory = dirname(path);
  for (let depth = 0; depth < 4; depth++) {
    const cli = resolve(directory, "node_modules", "npm", "bin", cliName);
    if (existsSync(cli) && statSync(cli).isFile()) {
      return {
        resolvedPath: path,
        launchable: true,
        reason: null,
        runtimeExecutable: process.execPath,
        runtimeArgsPrefix: [cli],
      };
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return {
    resolvedPath: path,
    launchable: false,
    reason: "windows_batch_requires_shell",
  };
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
      return resolveBatchShim(resolvedPath);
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
        return resolveBatchShim(resolvedPath);
      }
      if (!canExecute(resolvedPath, input.platform)) {
        return { resolvedPath, launchable: false, reason: "not_executable" };
      }
      return { resolvedPath, launchable: true, reason: null };
    }
  }
  return { resolvedPath: null, launchable: false, reason: "not_found" };
}
