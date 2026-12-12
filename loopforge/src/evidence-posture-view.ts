/** v4.1.4: the ONE renderer of a persisted evidence posture.
 *
 *  The prompt's Machine Evidence section and the state file's Machine Evidence
 *  section read the same formatter, so a committed round cannot be described
 *  two different ways. `compact` only shortens the displayed arrays; it never
 *  changes the posture or its counts. The renderer states observations only:
 *  command statuses and exit codes, entrypoint changes, the workspace delta
 *  and the last round that observably changed the workspace.
 */

import type { EvidencePosture } from "./protocol.js";

export interface EvidencePostureViewOptions {
  /** Prompt/profile display: shorter arrays and no provider list. */
  compact?: boolean;
  /** Prompt display: omit rows whose collections were observed empty. */
  omitEmptyCollections?: boolean;
  /** The latest committed round whose workspace observation showed a change. */
  lastWorkspaceChangeRound?: number | null;
}

const COMPACT_CAPS = {
  providers: 8,
  commands: 8,
} as const;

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

/** Render the body lines of a Machine Evidence section. The caller owns the
 *  heading and the authority sentence. */
export function formatEvidencePostureLines(
  posture: EvidencePosture,
  options: EvidencePostureViewOptions = {},
): string[] {
  const compact = options.compact === true;
  const lines: string[] = [];

  if (posture.commands.length === 0) {
    if (!options.omitEmptyCollections) lines.push("- commands: none");
  } else {
    const shown = compact
      ? posture.commands.slice(0, COMPACT_CAPS.commands)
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

/** ONE line for an in-context continuation or a rejected attempt. The full
 *  posture stays pullable through explain/state. */
export function formatEvidencePostureSummary(
  posture: EvidencePosture,
  options: Pick<EvidencePostureViewOptions, "omitEmptyCollections"> = {},
): string {
  const commands = posture.commands.length === 0
    ? (options.omitEmptyCollections ? "" : "no commands")
    : posture.commands.map(commandText).join(", ");
  const commandPart = commands.length > 0 ? `${commands}; ` : "";
  return `R${posture.round}: ${commandPart}workspace ${workspaceText(posture)}`;
}

/** The fixed sentence that keeps Machine Evidence distinct from a judgment of
 *  the Agent's work. */
export const MACHINE_EVIDENCE_AUTHORITY =
  "Machine Evidence records what the machine observed; it is not a judgment " +
  "of the Agent's work. Full observations (argv, exit codes, output excerpts): " +
  "`loopforge_status view=explain`.";
