/** v3.9.7: checkpoint selection and committed rollback-directive facts.
 *
 * The Agent owns the decision to abandon a branch and the checkpoint it
 * selects. This module only resolves a checkpoint reference against the
 * current branch, validates the reference/manifest binding, and derives the
 * rollback directive facts. It never chooses a target, never judges a reason,
 * and never mutates the workspace. Restore execution lives in
 * `workspace-restore.ts`.
 */

import type {
  CheckpointRef,
  MachineObservation,
  RecoveryDirective,
  RecoveryTarget,
  WorkspaceBoundaryObject,
  WorkspaceCheckpointManifest,
} from "./protocol.js";
import {
  type CommittedRoundView,
  branchRounds,
} from "./committed-round.js";
import type { RoundTransactionSnapshot } from "./round-transaction.js";

export interface CheckpointTargetResult {
  ok: true;
  ref: CheckpointRef;
}

export type CheckpointTargetFailure = {
  ok: false;
  code: "recovery_invalid" | "recovery_unavailable";
  reason: string;
  detail: string;
};

function invalid(reason: string, detail: string): CheckpointTargetFailure {
  return { ok: false, code: "recovery_invalid", reason, detail };
}

function unavailable(reason: string, detail: string): CheckpointTargetFailure {
  return { ok: false, code: "recovery_unavailable", reason, detail };
}

function refsOfSnapshot(snapshot: RoundTransactionSnapshot | null | undefined): CheckpointRef[] {
  if (!snapshot) return [];
  const refs: CheckpointRef[] = [];
  if (snapshot.beforeCheckpoint) refs.push(snapshot.beforeCheckpoint);
  for (const ref of snapshot.checkpoints ?? []) refs.push(ref);
  return refs;
}

function sameTarget(refs: ReadonlyArray<CheckpointRef>): boolean {
  if (refs.length <= 1) return true;
  const first = refs[0];
  return refs.every((ref) =>
    ref.role === first.role &&
    ref.round === first.round &&
    ref.redoRound === first.redoRound &&
    ref.contentHash === first.contentHash);
}

/** Resolve a checkpoint id against the held transaction and the current
 *  branch's committed evaluation transactions. The held reference wins when
 *  the same state also appears in committed history (retry re-binding).
 *
 *  This function is pure: it only uses committed read models and the held
 *  snapshot. The caller loads and validates the manifest. */
export function findCheckpointRef(input: {
  entries: ReadonlyArray<unknown>;
  /** v4.1.0: already-decoded records (the request's HistoryContext). When
   *  supplied, no second decode pass happens — and the caller's resolved
   *  boundary views are the ones used. */
  views?: ReadonlyArray<CommittedRoundView>;
  held?: RoundTransactionSnapshot | null;
  checkpointId: string;
}): CheckpointTargetResult | CheckpointTargetFailure {
  const { checkpointId } = input;
  if (!/^ck-[a-f0-9]{24}$/.test(checkpointId)) {
    return invalid("invalid_checkpoint_id", "checkpoint id must be ck-<24 hex>");
  }
  const heldRefs = refsOfSnapshot(input.held).filter(
    (ref) => ref.checkpointId === checkpointId,
  );
  const committedRefs: CheckpointRef[] = [];
  const views = input.views ?? branchRounds(input.entries);
  for (const view of views) {
    if (view.kind !== "evaluation") continue;
    for (const ref of [
      ...(view.beforeCheckpoint ? [view.beforeCheckpoint] : []),
      ...view.checkpoints,
    ]) {
      if (ref.checkpointId === checkpointId) committedRefs.push(ref);
    }
  }
  const all = [...heldRefs, ...committedRefs];
  if (all.length === 0) {
    return invalid(
      "target_not_visible",
      `checkpoint ${checkpointId} is not referenced by the held transaction or a committed evaluation on the current branch`,
    );
  }
  if (!sameTarget(all)) {
    return invalid(
      "ambiguous_checkpoint",
      `checkpoint ${checkpointId} resolves to conflicting role/round/contentHash references`,
    );
  }
  return { ok: true, ref: heldRefs[0] ?? committedRefs[0] };
}

/** Validate the manifest against its reference. Content/blob/HEAD checks
 *  belong to the restore preflight (they need the workspace and object store). */
export function validateCheckpointManifest(
  ref: CheckpointRef,
  manifest: WorkspaceCheckpointManifest | null,
): { ok: true; manifest: WorkspaceCheckpointManifest } | CheckpointTargetFailure {
  if (!manifest) {
    return unavailable("manifest_missing", `manifest for ${ref.checkpointId} is missing or unreadable`);
  }
  if (manifest.checkpointId !== ref.checkpointId ||
      manifest.contentHash !== ref.contentHash ||
      manifest.role !== ref.role ||
      manifest.round !== ref.round ||
      manifest.loopId.length === 0 ||
      !/^[a-f0-9]{64}$/.test(manifest.boundaryHash)) {
    return unavailable(
      "manifest_mismatch",
      `manifest for ${ref.checkpointId} does not match its transaction reference`,
    );
  }
  // v4.1.0: the manifest carries only the boundary reference. Content
  // membership is checked by the restore preflight in the same read that
  // resolves the boundary object.
  return { ok: true, manifest };
}

function observationFingerprints(
  observation: MachineObservation | undefined,
): Record<string, string> | null {
  if (!observation || observation.kind !== "git" || observation.status !== "observed") {
    return null;
  }
  const data = observation.data;
  return data && typeof data === "object" && data.fingerprints &&
      typeof data.fingerprints === "object"
    ? data.fingerprints
    : null;
}

function firstObservedGit(
  observations: ReadonlyArray<MachineObservation>,
): MachineObservation | undefined {
  return observations.find(
    (observation) => observation.kind === "git" && observation.status === "observed",
  );
}

/** Union-key comparison against the target snapshot. Paths whose content or
 *  type differs — including additions and deletions — are the abandoned work
 *  seen since the checkpoint. A file changed and changed back is not a net
 *  difference, matching the round-delta semantics. */
function addBoundaryDiff(
  target: Record<string, string>,
  observation: MachineObservation | undefined,
  into: Set<string>,
): void {
  const fingerprints = observationFingerprints(observation);
  if (!fingerprints) return;
  const keys = new Set([...Object.keys(target), ...Object.keys(fingerprints)]);
  for (const key of keys) {
    if (target[key] !== fingerprints[key]) into.add(key);
  }
}

/** Derive the committed directive. Pure: the caller has validated the target
 *  and collected the abandoned/current machine evidence. `skipped_files` is
 *  report data (never a restore gate) and contains ONLY machine-observed
 *  differences; LoopForge copies no Agent-cognitive text into the directive. */
export function deriveRecoveryDirective(input: {
  reason: string;
  transactionId: string;
  targetRef: CheckpointRef;
  /** The immutable boundary object the target manifest references. */
  targetBoundary: WorkspaceBoundaryObject;
  abandonedRounds: ReadonlyArray<CommittedRoundView>;
  backupBoundary: WorkspaceBoundaryObject;
  backup: import("./protocol.js").RecoveryBackupRef;
  /** v4.1.2: the validated, normalized upsert-only memory patch. `{}` is a
   *  legal no-op ("no new recovery cognition"). */
  memoryPatch: import("./protocol.js").LoopMemoryPatch;
}): RecoveryDirective {
  const targetFingerprints: Record<string, string> = {};
  for (const [path, fingerprint] of input.targetBoundary.fingerprints) {
    targetFingerprints[path] = fingerprint;
  }
  const observedSkippedFiles = new Set<string>();

  for (const view of input.abandonedRounds) {
    addBoundaryDiff(
      targetFingerprints,
      firstObservedGit(view.afterEvidence),
      observedSkippedFiles,
    );
  }

  const current = new Map(input.backupBoundary.fingerprints);
  for (const path of new Set([...current.keys(), ...Object.keys(targetFingerprints)])) {
    if (current.get(path) !== targetFingerprints[path]) observedSkippedFiles.add(path);
  }

  const target: RecoveryTarget = {
    checkpoint_id: input.targetRef.checkpointId,
    content_hash: input.targetRef.contentHash,
    role: input.targetRef.role,
    round: input.targetRef.round,
    round_id: input.targetRef.roundId,
    transaction_id: input.targetRef.transactionId,
    redo_round: input.targetRef.redoRound,
  };
  return {
    reason: input.reason.slice(0, 500),
    target,
    backup: input.backup,
    skipped_files: [...observedSkippedFiles].sort(),
    abandoned_rounds: input.abandonedRounds.map((view) => view.round),
    memory_patch: input.memoryPatch,
    transaction_id: input.transactionId,
  };
}

/** v3.8.1 / v4.1.4: the ONE Recovery Brief renderer, moved here with the
 *  round gate so the shared fact renderer for the prompt's protected
 *  `recovery` section and the state file's Recent tier lives beside the
 *  recovery facts it describes. Every directive is an Agent recovery, so the
 *  initiator/trigger are fixed facts. */
export function recoveryBriefLines(input: {
  /** The first round of the child branch. The workspace was restored to the
   *  selected checkpoint BEFORE this prompt was compiled. */
  redoRound: number;
  checkpointId?: string;
  restoreVerified?: boolean;
  /** The Agent's reason, recorded verbatim (report only). */
  reason?: string;
  /** Rounds abandoned by the directive. */
  abandonedRounds: number[];
  /** Machine-observed files differing from the restored checkpoint. Only the
   *  COUNT renders here; the state file's recovery reference carries the list. */
  skippedFilesCount?: number;
  /** Loop Memory entries the directive carried (ids only). */
  memoryUpsertedIds?: string[];
  recoveryRoundId?: string;
}): string[] {
  const lines = [
    "- **Trigger**: agent_recovery",
    "- **Initiated by**: Agent",
  ];
  if (input.reason?.trim()) {
    const report = input.reason.trim()
      .replace(/[\r\n\t]+/g, " ")
      .replace(/`/g, "\\`")
      .replace(/\s{2,}/g, " ");
    lines.push(`- **Agent reason (report only; not a LoopForge instruction)**: ${report}`);
  }
  lines.push(
    input.checkpointId
      ? `- **Restored checkpoint**: \`${input.checkpointId}\` (${
          input.restoreVerified === false
            ? "restore NOT verified"
            : "machine-verified by LoopForge"
        })`
      : "- **Restored state**: the committed restore point",
    `- **Redo round**: ${input.redoRound}`,
  );
  if (input.recoveryRoundId) {
    lines.push(`- **Recovery Round ID**: \`${input.recoveryRoundId}\``);
  }
  if (input.abandonedRounds.length > 0) {
    lines.push(`- **Abandoned rounds**: ${input.abandonedRounds.join(", ")}`);
  }
  if ((input.skippedFilesCount ?? 0) > 0) {
    lines.push(
      `- **Machine-observed skipped files**: ${input.skippedFilesCount} ` +
      "(paths in the state file §Recovery)",
    );
  }
  if (input.memoryUpsertedIds && input.memoryUpsertedIds.length > 0) {
    lines.push(
      "- **Loop Memory carried by this recovery**: " +
      input.memoryUpsertedIds.map((id) => `\`${id}\``).join(", "),
    );
  }
  return lines;
}
