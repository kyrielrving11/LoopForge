/** Persisted observations for derived state and explicit result reads. */

import type { EvidencePosture } from "./protocol.js";

export interface EvidencePostureViewOptions {
  /** Shorten command lists and omit providers for terminal output. */
  compact?: boolean;
  /** The latest committed round whose workspace observation showed a change. */
  lastWorkspaceChangeRound?: number | null;
}

const COMPACT_COMMANDS = 8;

function moreLine(hidden: number): string {
  return hidden > 0 ? ` (+${hidden} more)` : "";
}

/** v4.1.4: the last committed round whose observation saw a workspace change,
 *  or null when none is visible. Unknown rounds never count. */
export function lastObservedWorkspaceChange(
  rounds: ReadonlyArray<{ round: number; evidencePosture?: EvidencePosture | null }>,
): number | null {
  let latest: number | null = null;
  for (const round of rounds) {
    const posture = round.evidencePosture;
    if (!posture || posture.kind !== "evaluation") continue;
    if (posture.workspace.status !== "observed") continue;
    if (posture.workspace.changedPathCount > 0 ||
        posture.workspace.headMoved === true) {
      if (latest === null || posture.round > latest) latest = posture.round;
    }
  }
  return latest;
}

/** v4.1.4: the ONE rendering of the last observed workspace change. It is a
 *  fact about the branch, not about one posture, so a section that lists
 *  several postures prints it once. */
export function formatLastWorkspaceChangeLine(round: number | null): string {
  return "- last observed workspace change: " +
    (round === null ? "none observed" : `R${round}`);
}

function workspaceText(posture: EvidencePosture): string {
  switch (posture.workspace.status) {
    case "observed": {
      const count = posture.workspace.changedPathCount;
      const head = posture.workspace.headMoved === true
        ? " · HEAD moved"
        : posture.workspace.headMoved === false
          ? " · HEAD unchanged"
          : "";
      return `${count} path${count === 1 ? "" : "s"} changed${head}`;
    }
    case "unknown":
      return "unknown";
    default:
      return "not applicable";
  }
}

function commandText(command: EvidencePosture["commands"][number]): string {
  const details: string[] = [];
  if (command.status !== "passed" && command.exitCode !== null) {
    details.push(`exit ${command.exitCode}`);
  } else if (command.exitCode !== null && command.exitCode !== 0) {
    details.push(`exit ${command.exitCode}`);
  }
  if (command.required) details.push("required");
  if (command.entrypointChanged === true) details.push("entrypoint changed");
  if (command.entrypointChanged === null) details.push("entrypoint unknown");
  return `${command.commandId}=${command.status}` +
    (details.length > 0 ? ` (${details.join(", ")})` : "");
}

/** Render existing observations without running checks or deriving a verdict. */
export function formatEvidencePostureLines(
  posture: EvidencePosture,
  options: EvidencePostureViewOptions = {},
): string[] {
  const compact = options.compact === true;
  const lines: string[] = [];

  if (posture.commands.length === 0) {
    lines.push("- commands: none");
  } else {
    const shown = compact
      ? posture.commands.slice(0, COMPACT_COMMANDS)
      : posture.commands;
    lines.push(
      "- commands: " +
      shown.map(commandText).join(", ") +
      moreLine(posture.commands.length - shown.length + posture.omitted.commands),
    );
  }

  lines.push(`- workspace: ${workspaceText(posture)}`);

  if (options.lastWorkspaceChangeRound !== undefined) {
    lines.push(formatLastWorkspaceChangeLine(options.lastWorkspaceChangeRound));
  }

  if (!compact) {
    if (posture.providers.length === 0) {
      lines.push("- providers: none");
    } else {
      lines.push(
        "- providers: " +
        posture.providers.map((provider) =>
          `${provider.providerId} (${provider.kind})=${provider.status}`,
        ).join(", ") +
        moreLine(posture.omitted.providers),
      );
    }
  }
  return lines;
}
