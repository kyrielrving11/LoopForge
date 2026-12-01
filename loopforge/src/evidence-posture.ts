/** v4.1.4: the ONE evidence-posture derivation — pure observations.
 *
 *  The posture records what the machine observed in a round. It is not a
 *  task-success verdict, a coverage judgment, an acceptance label or a gate
 *  input: there is no `status`, no machine success or failure conclusion and
 *  no finding list. Command results, exit codes, entrypoint changes, the Git
 *  workspace delta and inter-round drift are facts.
 *
 *  The coordinator calls `deriveEvidencePosture` exactly once per round
 *  (before the transaction is committed), persists the result inside that
 *  transaction, and every read surface consumes the persisted copy. The raw
 *  observations remain the underlying facts — the posture is a compact
 *  projection of the same transaction, not a second store.
 */

import type {
  EvidencePosture,
  InterRoundDrift,
  MachineObservation,
  ObservationStatus,
} from "./protocol.js";
import type { ObservationDelta } from "./evidence-provider.js";
import { commandEntrypointChanged, gitDeltaState } from "./evidence-provider.js";
import { gitRoundFacts } from "./git-facts.js";

/** Fixed, code-level display caps. They are never policy. */
export const EVIDENCE_POSTURE_CAPS = {
  providers: 16,
  commands: 16,
} as const;

/** Locale-independent ordering: the same input must produce the same JSON in
 *  every environment. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function capList<T>(
  values: ReadonlyArray<T>,
  cap: number,
): { items: T[]; omitted: number } {
  const limit = Math.max(0, cap);
  if (values.length <= limit) return { items: [...values], omitted: 0 };
  return { items: values.slice(0, limit), omitted: values.length - limit };
}

/** The empty posture of a rollback directive: abandoning a branch makes no
 *  success claim and produces no evidence, so nothing is fabricated. */
export function rollbackEvidencePosture(round: number): EvidencePosture {
  return {
    round,
    kind: "rollback",
    workspace: { status: "not_applicable", changedPathCount: 0, headMoved: null },
    providers: [],
    commands: [],
    interRoundDrift: { status: "not_applicable", reason: "rollback" },
    omitted: { providers: 0, commands: 0 },
  };
}

export interface EvidencePostureInput {
  round: number;
  kind: "evaluation" | "rollback";
  afterEvidence: ReadonlyArray<MachineObservation>;
  evidenceDeltas: ReadonlyArray<ObservationDelta>;
  /** Entrypoints whose current content differs from the round-start trust
   *  baseline. */
  entrypointDrift?: ReadonlySet<string>;
  /** Whether a round-start baseline exists for this round. */
  entrypointBaselineAvailable?: boolean;
  /** v4.0.9: the previous after-boundary vs this round's before-boundary. */
  interRoundDrift: InterRoundDrift;
}

const PROVIDER_KIND_RANK: Record<"git" | "custom", number> = {
  git: 0,
  custom: 1,
};

function providerEntries(
  observations: ReadonlyArray<MachineObservation>,
): EvidencePosture["providers"] {
  const byKey = new Map<string, EvidencePosture["providers"][number]>();
  for (const observation of observations) {
    // Command observations are reported under `commands`; this list is the
    // Git/custom provider surface.
    if (observation.kind === "command") continue;
    byKey.set(`${observation.kind}\u0000${observation.providerId}`, {
      providerId: observation.providerId,
      kind: observation.kind,
      status: observation.status,
    });
  }
  return [...byKey.values()].sort((left, right) =>
    PROVIDER_KIND_RANK[left.kind] - PROVIDER_KIND_RANK[right.kind] ||
    compareText(left.providerId, right.providerId));
}

function commandEntries(
  observations: ReadonlyArray<MachineObservation>,
  deltas: ReadonlyArray<ObservationDelta>,
  drifted: ReadonlySet<string>,
  baselineAvailable: boolean,
): EvidencePosture["commands"] {
  const git = gitDeltaState(deltas);
  const byId = new Map<string, EvidencePosture["commands"][number]>();
  for (const observation of observations) {
    if (observation.kind !== "command") continue;
    // A collector-synthesized failure observation (unavailable/timeout/error)
    // may carry no per-command data. It is still a provider-level fact, but it
    // cannot be attributed to a command id, so it does not invent one.
    const commandId = observation.data.commandId;
    if (typeof commandId !== "string" || commandId.length === 0) continue;
    byId.set(commandId, {
      commandId,
      status: observation.status,
      required: observation.data.required === true,
      exitCode: typeof observation.data.exitCode === "number"
        ? observation.data.exitCode
        : null,
      entrypointChanged: commandEntrypointChanged(
        observation, git, drifted, baselineAvailable),
    });
  }
  return [...byId.values()].sort((left, right) =>
    compareText(left.commandId, right.commandId));
}

function workspaceEntry(
  deltas: ReadonlyArray<ObservationDelta>,
): EvidencePosture["workspace"] {
  const git = gitDeltaState(deltas);
  // HEAD movement is derived ONCE here, from the same delta pair. A read
  // surface uses this persisted fact instead of replaying the round.
  const facts = gitRoundFacts(deltas);
  const headMoved = facts.headBefore !== null && facts.headAfter !== null
    ? facts.headBefore !== facts.headAfter
    : null;
  if (git.state === "observed") {
    return {
      status: "observed",
      changedPathCount: git.changedFiles.size,
      headMoved,
    };
  }
  return { status: git.state, changedPathCount: 0, headMoved };
}

/** Derive the ONE evidence posture of a round. Pure, deterministic and
 *  independent of any current policy. */
export function deriveEvidencePosture(
  input: EvidencePostureInput,
): EvidencePosture {
  if (input.kind === "rollback") {
    return rollbackEvidencePosture(input.round);
  }
  const providers = providerEntries(input.afterEvidence);
  const commands = commandEntries(
    input.afterEvidence,
    input.evidenceDeltas,
    input.entrypointDrift ?? new Set(),
    input.entrypointBaselineAvailable === true,
  );
  const workspace = workspaceEntry(input.evidenceDeltas);

  const cappedProviders = capList(providers, EVIDENCE_POSTURE_CAPS.providers);
  const cappedCommands = capList(commands, EVIDENCE_POSTURE_CAPS.commands);

  return {
    round: input.round,
    kind: "evaluation",
    workspace,
    providers: cappedProviders.items,
    commands: cappedCommands.items,
    interRoundDrift: input.interRoundDrift,
    omitted: {
      providers: cappedProviders.omitted,
      commands: cappedCommands.omitted,
    },
  };
}

/** Whether an observation status leaves the boundary undetermined. Recorded
 *  as a fact everywhere; never treated as a pass. */
export function isIndeterminateStatus(status: ObservationStatus): boolean {
  return status === "timeout" || status === "unavailable" ||
    status === "error" || status === "aborted";
}
