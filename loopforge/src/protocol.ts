/** LoopForge-loop_compile — TypeScript protocol definitions.
 *
 * All types exchanged between the Main Agent and LoopForge flow through
 * these interfaces. This is the contract layer — no implementation logic.
 * The generated JSON Schema in `loopforge-protocol.json` is the complete,
 * machine-readable wire contract; `$defs` is the authoritative type set.
 */

// ── Enums ──────────────────────────────────────────────────────────────────

// Type-only import — erased at runtime, no dependency cycle with
// canonical-state.ts (which imports protocol.ts for its types).

export enum AgentStatus {
  OK = "ok",
  ERROR = "error",
  STALLED = "stalled",
}

// ── Request schemas ─────────────────────────────────────────────────────────

// ── Agent Self-Evaluation (autonomous loop feedback) ────────────────────────

/** v4.1.2: the Agent's committed decision about the NEXT round's context.
 *
 *  It is a semantics decision, never a LoopForge derivation: the Agent decides
 *  whether another round is worth continuing in this model conversation or
 *  should start in a new one. The compiler reads the committed value and maps
 *  it to `same_invocation / agent_continuation` or
 *  `fresh_invocation / agent_requested`. It never overrides a hard boundary
 *  (retry, rejection escalation, recovery redo, first round, invocation
 *  recovery).
 *
 *  The value is a strict subset of `PromptContextMode`; the two vocabularies
 *  must not drift (pinned by a test). */
export type NextContext = "same_invocation" | "fresh_invocation";

/** The ONE runtime whitelist for `SelfEvaluation.next_context`. */
export const NEXT_CONTEXTS = [
  "same_invocation",
  "fresh_invocation",
] as const satisfies readonly NextContext[];

export function isNextContext(value: unknown): value is NextContext {
  return value === "same_invocation" || value === "fresh_invocation";
}

/** Structured self-evaluation submitted at the round boundary.
 *  The agent outputs this after completing each round.
 *
 *  v4.1.2: every evaluation carries `memory_patch` (the ONE cognitive
 *  channel) and — only while continuing — `next_context`, the Agent's
 *  explicit choice for the next round's model conversation. `{}` is a legal
 *  no-op patch: "I checked and nothing durable changed". `output_summary`
 *  remains a genuinely optional report. `claims` is the ONE claims channel
 *  (`cr-` only, advisory). The Round Contract channel and the old
 *  cognitive forms (`wrong_assumptions`, `open_questions`, `subtask_boundary`,
 *  `retroactiveClaims`, sub-goals) are deleted — Loop Memory is the one
 *  cognitive channel. Guidance states what it is for, never a list of what
 *  to save.
 *
 *  Optional fields are normalized leniently and never dropped silently: the
 *  normalizer returns stable diagnostics for every correction, and a committed
 *  transaction persists them with the submitted-field manifest. Unknown
 *  fields (including every deleted field) are dropped with `unknown_field`.
 *  The required contract fields are different: a missing/invalid
 *  `memory_patch` or `next_context` is a hard `evaluation_invalid`, never a
 *  default.
 *
 *  `objective_refinement` evolves the OVERALL starting objective (the working
 *  version of `OperatorAcceptance.task`), not the current round's task. It is
 *  event-driven and never changes criteria or hard constraints. */
/** Author text stays verbatim. Missing title/sources inherit. Null clears
 * the title and [] clears citations. A ref never asserts support or truth. */
export interface LoopMemoryEntry {
  id: string;
  text: string;
  title?: string | null;
  sources?: string[];
}

export type MemoryWatchOp =
  | { op: "bind"; id: string; memoryId: string; on: "object" | "revision" | "addition"; ref: string }
  | { op: "seen"; id: string; through: string }
  | { op: "transfer"; id: string; to: string }
  | { op: "mute" | "resume" | "unbind"; id: string };

/** One atomic patch. Recovery accepts only upsert. show_next requires a
 * continuing evaluation and applies to the direct successor only. */
export interface LoopMemoryPatch {
  upsert?: LoopMemoryEntry[];
  remove?: string[];
  expand?: string[];
  shelve?: string[];
  watch?: MemoryWatchOp[];
  show_next?: string[];
}

/** round dates the text, even if the author later edits its provenance. */
export interface LoopMemoryViewEntry {
  id: string;
  text: string;
  round: number;
}

/** Exact patch positions within one lifetime of an ID. */
export interface MemoryVersion {
  id: string;
  lifetime: string;
  versionRef: string;
  textRef: string;
  title: string | null;
  titleRef: string;
  sources: { ref: string; first: string; selected: string; selectedFor: string }[];
  sourcesRef: string;
  visibilityRef: string;
  expanded: boolean;
  showRound?: number;
}

export interface MemoryWatch {
  id: string;
  memoryId: string;
  on: "object" | "revision" | "addition";
  ref: string;
  boundAt: string;
  changedAt: string;
  muted: boolean;
  /** Object encounters must occur after registration or resumption. */
  encounterAfter?: string;
  /** Local position of the last explicitly acknowledged change. */
  seenRef?: string;
}

/** Derived from visible facts only. No history copies or source bodies. */
export interface LoopMemoryView {
  entries: LoopMemoryViewEntry[];
  versions: MemoryVersion[];
  watches: MemoryWatch[];
  expanded: string[];
  showNext: string[];
  matches: { memoryId: string; watchIds: string[] }[];
  pendingChanges: number;
  /** UTF-16 length of current bodies, for metrics only. */
  chars: number;
  hash: string;
}

/** Author changes are separate from entry counts and delivery coverage. */
export interface LoopMemoryEffect {
  upserted: string[];
  removed: string[];
  entries_after: number;
  chars_after: number;
  display?: { shown: string[]; omitted: string[] };
  changed?: { id: string; versionRef: string; expanded: boolean; showRound?: number }[];
  registrations?: (MemoryWatch | { id: string; unbound: true })[];
}

export interface SelfEvaluation {
  /** The ONE round conclusion. `success` requires `should_continue=false`;
   *  `blocked` requires `should_continue=false` and a non-empty `blocker`;
   *  `partial` and `failed` require `should_continue=true`. The round gate
   *  rejects either nonterminal outcome when it is submitted as a stop. */
  outcome: RoundOutcome;
  /** Optional, specific summary of what was DONE this round. It is always an
   *  Agent report — never machine evidence, never current governance and
   *  never a completion requirement. Omit when there is nothing useful to
   *  report. */
  output_summary?: string;
  /** The Agent's logical round-boundary decision: false stops the loop after
   *  this accepted round; true asks the runner to prepare a successor round.
   *  A continuing round must also carry `next_context`; a stopping round must
   *  omit it. `maxRounds` remains the runner's hard stop. */
  should_continue: boolean;
  /** P0: New constraints discovered during this round that were not
   *  known before. Merged into the active constraint set by the compiler.
   *  Omit or leave empty if none discovered. */
  discovered_constraints?: string[];
  /** v4.1.4: the Agent's advisory criterion claims. `met` / `remaining` are
   *  declarations, never machine evidence; an unknown or malformed id is
   *  dropped by the normalizer. `outcome: "success"` cannot carry a
   *  `remaining` claim (a payload contract, `success_with_remaining_claim`). */
  claims?: CriterionClaim[];
  /** P5: Constraints that the agent now believes are wrong or irrelevant.
   *  Removed from the active constraint set by the compiler.
   *  Omit or leave empty if none. */
  retracted_constraints?: string[];
  /** Multi-agent: Results of sub-agent / Worker delegations this round.
   *  The main agent reports what it delegated; the report is saved inside the
   *  committed transaction for audit. Omit or leave empty if none occurred. */
  worker_results?: WorkerResult[];
  /** v4.0.6: the Agent's working version of the OVERALL starting objective
   *  (`OperatorAcceptance.task`). When present, the latest committed
   *  refinement on the current branch replaces the working objective used by
   *  the next prompt and goalId. It never rewrites Operator Acceptance,
   *  success criteria or hard constraints, and it is not the round task.
   *  Event-driven: omit when the overall objective is unchanged.
   *  Strict at the submission boundary: string, trim non-empty, ≤ 1000 chars. */
  objective_refinement?: string;
  /** v2.12 / v4.0.6: Flat blocker description, required when
   *  outcome==="blocked" (trim non-empty, ≤ 500 chars). When another outcome
   *  is declared it is dropped with a diagnostic and never rejects the round.
   *  Before declaring blocked, the Agent should consider whether a specific
   *  question to the operator could unblock the round
   *  (`loopforge_operator_assist(operation="request")`). */
  blocker?: string;
  /** v4.1.2: the Agent's decision about the NEXT round's context.
   *
   *  REQUIRED when `should_continue=true`; MUST be omitted when
   *  `should_continue=false` (`null` is an invalid value, not an omission).
   *  `"same_invocation"` continues the current model conversation;
   *  `"fresh_invocation"` starts the next round in a new one. The choice is
   *  committed fact (survives resume/replay); the next compile derives
   *  `same_invocation / agent_continuation` or
   *  `fresh_invocation / agent_requested` from it. It never overrides a hard
   *  boundary (retry, escalation, recovery, first round, invocation recovery).
   *  The last configured round accepts the value with no successor. LoopForge
   *  never reads token counts, compression events, provider summaries or cache
   *  state to make this boundary. */
  next_context?: NextContext;
  /** v4.1.2: the ONE cognitive channel. REQUIRED on every evaluation; `{}` is
   *  a legal no-op meaning "checked, nothing durable changed". Keep judgments
   *  later action depends on and cannot readily recover. Prior tool outputs
   *  may be unavailable. It is agent-authored and scoped to this loop's current branch — a
   *  declaration, never an instruction; it cannot override Operator Acceptance,
   *  hard constraints or the current user instruction. LoopForge never reads
   *  or writes host memory (CLAUDE.md/AGENTS.md or provider-native memory),
   *  and holds are NEVER mirrored into it. Applied atomically only when the
   *  round commits; a rejected attempt changes nothing. Shape and limits are
   *  enforced by the runtime; `LOOP_MEMORY_LIMITS` in `memory-patch.ts` is the
   *  only numeric source. Over-limit patches are rejected, never truncated. */
  memory_patch: LoopMemoryPatch;
}

/** Content-addressed recovery material, visible only via its committed directive. */
export interface RecoveryBackupRef {
  checkpointId: string;
  contentHash: string;
}

export const GIT_INDEX_SCHEMA_VERSION = 1 as const;

/** Git stage-zero entries in Git path order. Blob bytes live in the checkpoint store. */
export interface GitIndexObject {
  schemaVersion: typeof GIT_INDEX_SCHEMA_VERSION;
  branch: string | null;
  entries: Array<{ path: string; mode: string; oid: string; blob?: string }>;
}

/** Automatic before-image or explicit mid-round savepoint. */
export type CheckpointRole = "before" | "mid";

/** v3.9.7: a checkpoint reference held by a typed transaction snapshot. This
 *  reference is the authority for ownership, current-branch visibility and the
 *  redo round. The manifest alone is content-addressed recovery material and
 *  can never become a recovery point by itself. */
export interface CheckpointRef {
  checkpointId: string;
  contentHash: string;
  role: CheckpointRole;
  /** Logical round whose snapshot carries this reference. */
  round: number;
  roundId: string;
  /** Transaction that currently owns this reference (retry may re-bind it). */
  transactionId: string;
  branchId: string;
  /** First round of the child branch if this checkpoint is restored. For
   *  before/mid checkpoints this equals `round`. */
  redoRound: number;
  createdAt: number;
}

/** v4.0.0: the ONE transport projection of the held round attempt.
 *
 *  It bundles the three identities a held-round call needs — the owning
 *  session, the logical round, and the exact transaction attempt — so a client
 *  copies one object instead of three independent strings. It is DERIVED from
 *  the persisted session snapshot on every response; it is never persisted in
 *  the session document, a round transaction, a prompt artifact, guidance, or
 *  a receipt.
 *
 *  It is not a security token and grants no authority: the session lease plus
 *  an exact comparison against the held snapshot remain the only authority. A
 *  stale handle never submits work; a live session re-anchors through
 *  `loopforge_status`, and a lost prompt or missing live session is recovered
 *  through `loopforge_resume`. When supplied to `loopforge_pause` alongside
 *  sessionId, it limits the pause to this idle, live, leased attempt. This
 *  allows a host to withdraw a failed delivery without cancelling later work.
 *  An explicit operator pause without a handle can still interrupt work. */
export interface SubmissionHandle {
  sessionId: string;
  roundId: string;
  transactionId: string;
}

/** v4.1.0: the immutable workspace-boundary object version.
 *
 *  A boundary object is the physical encoding of one complete Git workspace
 *  boundary. It is not a second history and not a cognitive source: committed
 *  round/governance documents remain the only factual source, and the object
 *  is referenced by content hash from the documents that observed it. It
 *  deliberately excludes `dirty` display lists, checkpoint `contents` and the
 *  loop identity, so a before-phase observation and a before checkpoint that
 *  observed the same workspace share ONE object. */
export const WORKSPACE_BOUNDARY_SCHEMA_VERSION = 1 as const;

/** Full sha256 hex over the canonical boundary object (see
 *  `workspaceBoundaryHash`). The domain prefix keeps it separate from the
 *  content-blob namespace (`objects/<sha256>`). */
export type WorkspaceBoundaryHash = string;

export interface WorkspaceBoundaryObject {
  schemaVersion: typeof WORKSPACE_BOUNDARY_SCHEMA_VERSION;
  /** HEAD at the boundary. Omitted on an unborn HEAD. */
  head?: string;
  /** Explicit coverage statement; see GitObservationData. */
  coverage: "tracked_and_non_ignored_untracked";
  /** Canonical (code-unit path sorted) [path, fingerprint] pairs. The pair
   *  array avoids object key-order and duplicate-key ambiguity. */
  fingerprints: Array<[string, string]>;
}

/** v4.1.0: the persisted Git observation data (schema 3).
 *
 *  Only the display list, the verified boundary assertions and the immutable
 *  object reference are persisted — never the full fingerprint map. `head`
 *  and `coverage` are assertions the decoder verifies against the object. */
export interface PersistedGitObservationDataV3 {
  dirty: string[];
  head?: string;
  coverage: "tracked_and_non_ignored_untracked";
  boundaryHash: WorkspaceBoundaryHash;
}

/** v4.1.0: the runtime Git observation data. It carries the resolved
 *  fingerprints and, when a boundary store put succeeded at capture, the
 *  object hash. */
export interface RuntimeGitObservationDataV3 {
  dirty: string[];
  fingerprints: Record<string, string>;
  head?: string;
  coverage: "tracked_and_non_ignored_untracked";
  boundaryHash?: WorkspaceBoundaryHash;
}

/** v4.1.0: the checkpoint manifest version. The wire type, the store and the
 *  restore preflight all read this ONE constant. Version 2 replaced the inline
 *  boundary fingerprint map with a content-addressed `boundaryHash` reference.
 *  Version 3 also binds the symbolic branch and staged entries via indexHash. */
export const CHECKPOINT_SCHEMA_VERSION = 3 as const;

/** v3.9.7 / v4.1.0: the restore-relevant content manifest. The complete Git
 *  boundary is the immutable object named by `boundaryHash`; `contents` names
 *  the dirty regular files and symlinks whose bytes are stored as
 *  content-addressed blobs. Nothing in this manifest duplicates the boundary
 *  map, so a 10k-path workspace is stored once per distinct boundary.
 *
 *  `contentHash` binds the manifest to the object:
 *  sha256(JSON({schemaVersion, indexHash, boundaryHash, contents: sorted})). `createdAt`
 *  and `dirty` stay metadata and are never authoritative. */
export interface WorkspaceCheckpointManifest {
  /** SHA-256 of the canonical Git index and symbolic branch identity. */
  indexHash: string;
  schemaVersion: typeof CHECKPOINT_SCHEMA_VERSION;
  checkpointId: string;
  loopId: string;
  round: number;
  role: CheckpointRole;
  createdAt: number;
  dirty: string[];
  boundaryHash: WorkspaceBoundaryHash;
  contents: string[];
  coverage: "tracked_and_non_ignored_untracked";
  contentHash: string;
}

/** v3.9.7: The Agent's request to abandon the current branch and restore a
 *  checkpoint it selected. This is an ACTION, not an evaluation: it never
 *  carries outcome/output_summary/should_continue and never fabricates a
 *  SelfEvaluation. The checkpoint must be visible in the
 *  current held transaction or a committed evaluation transaction on the
 *  current branch. LoopForge records the directive, executes and verifies the
 *  restore, and only then issues the redo prompt. The reason is the Agent's
 *  judgment, recorded verbatim and never judged. */
export interface RecoveryRequest {
  target_checkpoint_id: string;
  reason: string;
  /** v4.1.2: REQUIRED upsert-only Loop Memory patch, committed atomically with
   *  the directive and visible only on the child branch. `{}` is a legal
   *  no-op ("no new recovery cognition"). `remove` is rejected as
   *  `recovery_invalid`: the Agent sees the entries already rendered in the
   *  redo prompt and can remove them in the redo round. */
  memory_patch: LoopMemoryPatch;
}

/** v4.1.1 / v4.1.4: Operator-declared metadata relating one success criterion
 *  to the commands that check it. `criterion` must match exactly one
 *  `success_criteria` text (normalized exact match); `verify_with` names
 *  configured after-capable commands. It is rendered beside the criterion and
 *  never labels it. The Agent can never add, change or remove a binding. */
export interface CriterionVerificationBinding {
  criterion: string;
  verify_with: string[];
}

/** v3.9.6: The operator-owned acceptance surface, written once in the root
 *  branch's round-1 evaluation transaction. Neither the Agent nor LoopForge
 *  may revise, replace, or retract it.
 *
 *  v4.1.4: `criterion_bindings` are Operator-declared METADATA only: they are
 *  validated at start and rendered beside the criterion (`verify_with`).
 *  LoopForge does not evaluate them per round, label criteria, reject on
 *  them or derive the stop reason from them. The only strictness is the
 *  existing `required: true` command rule. */
export interface OperatorAcceptance {
  task: string;
  success_criteria: string[];
  hard_constraints: string[];
  criterion_bindings?: CriterionVerificationBinding[];
}

/** v3.9.7: the committed recovery target. It references a checkpoint by id and
 *  content hash; the manifest is the one copy of the boundary. `redo_round`
 *  is the branch fence: parent rounds with `round < redo_round` are retained,
 *  and the child branch starts at `redo_round`. */
export interface RecoveryTarget {
  checkpoint_id: string;
  content_hash: string;
  role: CheckpointRole;
  /** Round that owns the checkpoint reference. */
  round: number;
  round_id: string;
  /** Transaction that owns the checkpoint reference. */
  transaction_id: string;
  /** First round of the child branch. */
  redo_round: number;
}

/** v4.0.1: the compile facts stamped into an evaluation transaction at commit.
 *  They are the machine-computed state the next compile carries forward, not
 *  Agent input. `task`/`goalId` serve level and replay; the constraint sets
 *  are the effective compile result. */
export interface CompiledRoundFacts {
  task: string;
  goalId: string;
  constraintsActive: string[];
  constraintsRetired: string[];
}

/** v3.9.7: A committed rollback directive. It is a typed event in the same
 *  round document as the abandoned/triggering transaction, not a normal
 *  round. `transaction_id` also names the child branch; the redo and all
 *  later transactions on that branch carry it as `branchId`.
 *
 *  The directive deliberately does NOT duplicate the target's HEAD or
 *  fingerprints: the checkpoint manifest is the one copy, bound by
 *  `target.content_hash`. `skipped_files` is a report fact derived from the
 *  target manifest vs. the abandoned boundaries; it is never a restore gate. */
export interface RecoveryDirective {
  /** Only committed directives authorize export of this recovery material. */
  backup: RecoveryBackupRef;
  /** The Agent's reason, recorded verbatim and never judged. */
  reason: string;
  target: RecoveryTarget;
  /** Machine-observed files that differ from the restored checkpoint. */
  skipped_files: string[];
  /** Every committed round abandoned by the directive. */
  abandoned_rounds: number[];
  /** v4.1.2: the Agent's REQUIRED upsert-only Loop Memory patch, applied
   *  atomically with the directive and visible only on the child branch
   *  (position `(redo_round, 0)`). `{}` is a legal no-op. */
  memory_patch: LoopMemoryPatch;
  /** The directive transaction; also the child branch identity. */
  transaction_id: string;
}

/** v2.12 / v4.0.6: the ONE round outcome, required on every evaluation.
 *  Shared by the dual gates, the stop mapping, and every read view. */
export type RoundOutcome = "success" | "partial" | "failed" | "blocked";

/** v3.9.1: One normalization diagnostic. The submission boundary NEVER drops
 *  an optional value silently: every drop, truncation or normalization is
 *  reported with a stable code and an actionable detail. Strict boundary
 *  failures use `handling: "rejected"` and are returned only for that attempt;
 *  they are never written to history. */
export type SubmissionDiagnosticHandling =
  | "dropped"
  | "truncated"
  | "normalized"
  | "rejected";

export interface SubmissionDiagnostic {
  /** Dotted field path, e.g. `memory_patch.upsert[0].id`. */
  path: string;
  /** Stable reason code (e.g. `unknown_field`, `not_array`, `too_many`). */
  code: string;
  handling: SubmissionDiagnosticHandling;
  /** What happened and how to correct it. */
  detail: string;
}

/** v3.9.1: How a submitted field was handled in the round's receipt. */
export type SubmissionReportHandling =
  | "saved"
  | "saved_not_expanded"
  | "dropped"
  | "truncated"
  | "normalized"
  | "not_applied";

/** v3.9.1: The machine's report of what one submission DID. It is derived
 *  from the transaction + the shared read model; it is never a second ledger. */
export interface SubmissionReceipt {
  round_id: string;
  attempt: number;
  disposition: "accepted" | "rejected" | "terminated" | "recovery" | "stopped";
  /** Which record, if any, the transaction persisted. A rollback directive is
   *  a committed record but NOT the submitted evaluation applied. */
  record: "committed" | "rollback_directive" | "none";
  entered_history: boolean;
  /** v4.0.6: the Agent-declared outcome. */
  agent_outcome: RoundOutcome | null;
  /** v4.0.6: the Agent's working objective refinement carried by this
   *  submission, verbatim; null means the working objective was unchanged. */
  objective_refinement: string | null;
  /** v4.0.4: the LoopForge terminal reason, when this submission stopped the
   *  loop. Derived read-view from the SAME `result.stopReason` that Explain,
   *  Replay and resume read; never persisted in the receipt and never
   *  re-derived from the Agent's outcome or the evidence posture. */
  loop_stop_reason: StopReason | null;
  /** v3.9.7: the checkpoint this submission was judged against. Present only
   *  when a pending rollback directive governed the submission — the redo.
   *  `restore_verified` reads the redo transaction's verified-restore marker;
   *  the directive itself remains the committed audit record. This is the
   *  redo's receipt projection of it, never a second ledger. */
  recovery_checkpoint?: {
    checkpoint_id: string;
    redo_round: number;
    reason: string;
    /** Machine result: the redo snapshot carries a restore marker produced by
     *  the verified restore. The directive remains the committed audit record. */
    restore_verified: boolean;
  };
  reports: Array<{
    path: string;
    handling: SubmissionReportHandling;
    detail?: string;
  }>;
  effects: {
    constraints_declared: string[];
    /** Effective retractions only, from the next compile's retired set. */
    constraints_retracted: string[];
    /** "observed" only when a next compile exists; never guess. */
    constraints_retraction: "observed" | "not_observed";
    /** Requests that resolved to no effective retraction. */
    constraints_not_retracted: string[];
    /** "observed" only when a next compile (or the next committed round's
     *  stamped active set) exists; "not_observed" for stop/terminate/reject/
     *  recovery. Never guess an active set from the agent's report. */
    constraints_activation: "observed" | "not_observed";
    constraints_active_after: string[] | null;
    constraints_not_expanded: string[];
    /** Applied changes only. Rejected submissions have no memory effect. */
    memory: LoopMemoryEffect | null;
    rollback: {
      redo_round: number;
      target_checkpoint_id: string;
      /** Pre-restore copy and the committed directive that authorizes its export. */
      backup?: RecoveryBackupRef;
      directive_transaction_id?: string;
      /** Machine-observed files that differ from the restored checkpoint. */
      skipped_files: string[];
      abandoned_rounds: number[];
      reason?: string;
    } | null;
  };
  verification: {
    /** v4.1.4: the ONE persisted evidence posture of this submission. */
    evidence_posture: EvidencePosture;
    /** v4.1.4: only a rejected/terminated attempt carries findings; an
     *  accepted round carries none. */
    checks: Array<{
      field: string;
      check: string;
      severity: string;
      detail: string;
      /** The concrete subject (command id or gate id). */
      ref?: string;
    }>;
  };
  prompt: {
    level: "l0" | "l1" | "l2";
    dropped_sections: string[];
    /** v4.0.2: the context boundary the NEXT prompt was compiled under, read
     *  from the same PromptArtifact that produced it. Absent only when no next
     *  artifact exists (terminal/rejected-without-retry paths). */
    context_mode?: PromptContextMode;
    context_reason?: PromptContextReason;
    /** v4.0.5: the host instruction this prompt carried, projected from the
     *  same artifact. null means none was provided for that invocation. */
    current_user_instruction?: string | null;
  } | null;
  diagnostics: SubmissionDiagnostic[];
}

/** v4.1.1: the model-facing summary of a `SubmissionReceipt`, returned by
 *  `loopforge_start` / `loopforge_next` / `loopforge_resume`.
 *
 *  The model reads it beside the next prompt every round, so it keeps only
 *  what the submission did that the prompt does not already show: the
 *  disposition, the reports that were not simply saved, and the derived state
 *  it changed. Machine evidence and findings are in the next prompt (or a
 *  terminal `stopDetail`); the Agent's own report is not echoed back. The full
 *  receipt stays available through `loopforge_status` (`last_submission`) and
 *  explain/replay. Optional keys are present only when they carry something. */
export interface SubmissionReceiptSummary {
  round_id: string;
  attempt: number;
  disposition: SubmissionReceipt["disposition"];
  loop_stop_reason?: StopReason;
  recovery_checkpoint?: NonNullable<SubmissionReceipt["recovery_checkpoint"]>;
  /** Submitted paths whose handling is not the disposition's default (saved
   *  when it applied, not_applied when it did not) or that carry a detail. */
  reports?: SubmissionReceipt["reports"];
  /** Non-empty derived-state changes only. */
  effects?: {
    constraints_declared?: string[];
    constraints_retracted?: string[];
    constraints_not_retracted?: string[];
    constraints_not_expanded?: string[];
    memory?: NonNullable<SubmissionReceipt["effects"]["memory"]>;
    rollback?: NonNullable<SubmissionReceipt["effects"]["rollback"]>;
  };
}


/** A single sub-agent / Worker delegation result (v1.9 — multi-agent).
 *  v3.7.1: `outcome` is the single reported fact. `success` is deleted —
 *  entries without a valid outcome are dropped by the parser, never
 *  derived. The whole array is optional and informational: it buys no
 *  machine verdict and an absent/empty array (no delegation this round)
 *  is always accepted. */
export interface WorkerResult {
  agentId: string;
  subTask: string;
  resultSummary: string;
  outcome: "success" | "partial" | "failed";
}

export function makeSelfEvaluation(
  overrides: Partial<SelfEvaluation> = {},
): SelfEvaluation {
  return {
    outcome: "failed",
    output_summary: "",
    should_continue: true,
    discovered_constraints: [],
    claims: undefined,
    retracted_constraints: [],
    worker_results: [],
    objective_refinement: undefined,
    blocker: undefined,
    memory_patch: { upsert: [], remove: [] },
    ...overrides,
  };
}

// ── Loop Compile types ──────────────────────────────────────────────────────

export interface LoopObjective {
  /** v4.0.6: the WORKING objective — the latest committed
   *  `objective_refinement` on the current branch, else the operator
   *  acceptance task. Criteria and hard constraints always come from the
   *  immutable `OperatorAcceptance`; a refinement only changes this text. */
  objective: string;
  success_criteria: string[];
  hard_constraints: string[];
  /** v4.1.4: the immutable Operator bindings, declared metadata only. */
  criterion_bindings?: CriterionVerificationBinding[];
  created_at_round: number;
  loop_id: string;
}

/** v4.1.4: Derived per-criterion status. The Operator's declared `verify_with`
 *  relation is rendered beside the criterion; the only other axis is the
 *  latest Agent claim. Zero persistence: derived from committed rounds. */
export interface CriterionStatus {
  /** Stable ID derived from the criterion text (cr-XXXXXXXX). */
  id: string;
  /** The criterion text as declared in the objective. */
  text: string;
  /** The Operator commands the criterion is declared to be verified with;
   *  empty when unbound. Metadata, never a per-round label. */
  verify_with: string[];
  /** The latest Agent claim, or null. */
  agent_claim: {
    outcome: "met" | "remaining";
    round: number;
  } | null;
}

export function makeLoopObjective(
  overrides: Partial<LoopObjective> = {},
): LoopObjective {
  return {
    objective: "",
    success_criteria: [],
    hard_constraints: [],
    created_at_round: 1,
    loop_id: "",
    ...overrides,
  };
}

/** The operator acceptance carried by a committed transaction is the same
 *  immutable surface the compiler used to derive the objective. */
export function operatorAcceptanceFromObjective(
  objective: LoopObjective,
): OperatorAcceptance {
  return {
    task: objective.objective,
    success_criteria: [...objective.success_criteria],
    hard_constraints: [...objective.hard_constraints],
    ...(objective.criterion_bindings
      ? { criterion_bindings: structuredClone(objective.criterion_bindings) }
      : {}),
  };
}

/** v2.3: Per-constraint lifecycle metadata for the active constraint set.
 *  Reconstructed each round from vault entries — no new persistence.
 *  v3.7: the time-aware decay arm (status inactive / discovered_at_round)
 *  was removed — active constraints never auto-demote. */
export interface ConstraintMeta {
  /** v2.11: Stable identifier derived from text hash (c-XXXXXXXX).
   *  The only name an agent can use to refer to this constraint — v3.8.1
   *  deleted every similarity fallback, so stable ids and normalized-exact
   *  text are the whole matching surface. */
  id: string;
  /** Normalized constraint text (the key). */
  text: string;
  /** Origin — criteria texts carry the cr-XXXXXXXX namespace (v3.3.1).
   *  `discovered` is an Agent declaration, never a machine fact;
   *  `unrecorded` means committed facts cannot establish an origin. */
  source: "hard" | "plan" | "criteria" | "discovered" | "unrecorded";
  /** First committed round of the current active provenance, when derivable.
   *  Absent (never 0) when the origin round cannot be established from
   *  committed facts. */
  source_round?: number;
}

export function makeConstraintMeta(
  overrides: Partial<ConstraintMeta> = {},
): ConstraintMeta {
  return {
    id: "",
    text: "",
    source: "discovered",
    ...overrides,
  };
}

export interface LoopRoundResult {
  round: number;
  /** v4.0.6: the Agent-declared outcome. Always present on an evaluation;
   *  rollback directives use `RoundProcessResult.agentOutcome = null`. */
  agentOutcome: RoundOutcome;
  output_summary?: string;
  /** P0: Constraints discovered during this round. */
  discovered_constraints?: string[];
  /** v4.1.4: the Agent's advisory criterion claims carried by this round. */
  claims?: CriterionClaim[];
  /** P5: Constraints retracted this round. */
  retracted_constraints?: string[];
  /** Multi-agent: Delegation results from this round.
   *  Set from SelfEvaluation.worker_results during buildLoopRequest. */
  worker_results?: WorkerResult[];
  /** v2.12: Flat blocker description (outcome==="blocked" only). */
  blocker?: string;
}

export function makeLoopRoundResult(
  overrides: Partial<LoopRoundResult> = {},
): LoopRoundResult {
  return {
    round: 0,
    output_summary: "",
    discovered_constraints: [],
    claims: undefined,
    retracted_constraints: [],
    worker_results: [],
    agentOutcome: "failed",
    blocker: undefined,
    ...overrides,
  };
}

export interface LoopCompileRequest {
  loop_id: string;
  round: number;
  /** The LOOP's task text for this compile. `goal_id` is no longer a request
   *  input: v4.0.6 derives it from the WORKING objective (the latest committed
   *  `objective_refinement`, else Operator Acceptance), so a refinement
   *  changes goal identity.
   *
   *  v4.0.5: this is the LOOP's task. It participates in density and state
   *  hashing. The latest host-provided user input for this invocation is
   *  `current_user_instruction`, which never changes `task`. */
  task: string;
  /** v4.0.5: the host's explicit user instruction for THIS invocation,
   *  trimmed only at display. The intake retains exact text. It is invocation input, not
   *  loop identity: it never rewrites `task`, the objective, criteria, hard
   *  constraints or goal identity. It projects into
   *  `CanonicalLoopState.currentUserInstruction` and the prompt/artifact; it
   *  is not evaluation input, not Loop Memory and not a gate fact. */
  current_user_instruction?: string;
  /** v4.0.5: set only by the held-attempt recompile path when the host
   *  declares the original invocation is gone (`invocationLost`). It selects
   *  `fresh_invocation / invocation_recovery` and L2 density for the SAME
   *  logical round/attempt. Not an Agent evaluation, not machine evidence. */
  invocation_recovery?: boolean;
  /** v4.1.1: the round the current in-context invocation began at, required
   *  only when compiling an in-context retry (`same_round_retry`). The
   *  compiler derives it for the other modes: a fresh invocation starts at
   *  `round`; a continuation inherits the previous committed artifact's
   *  value. Never Agent input. */
  invocation_start_round?: number;
  loop_objective: LoopObjective | null;
  constraints_from_plan: string[];
  /** Maximum rounds for this loop. Used by the state file header to show
   *  accurate progress (Round X / Y). */
  max_rounds?: number;
  /** Verification findings from the previous attempt. Prompt compilation uses
   *  these to select a rehydrate view and render the gate findings exactly
   *  once as part of the final prompt. */
  verification_flags?: VerificationFlag[];
  /** One-based submission-attempt number within the same logical round. Only
   * an enforcement rejection increments it (payload errors such as
   * `evaluation_invalid`/`contract_invalid` do not change attempt or the
   * handle). It does not advance `round`. */
  attempt: number;
  /** Structured enforcement feedback rendered into retry prompts. */
  rejection_notice: string;
  /** v4.0.3: the rejected attempt's transient evidence posture. Rendered only
   *  for a clean-context retry (`attempt > 1`,
   *  `contextMode === "fresh_invocation"`); it is never committed history,
   *  never Loop Memory and never a gate input. */
  retry_evidence_posture?: EvidencePosture;
  /** v4.0.3: compile-context fact — this prompt was compiled after a verified
   *  restore of the pending directive. Never Agent input, never persisted. */
  restore_verified?: boolean;
  /** v4.1.7: LoopForge's OWN fact — the derived state file could not be
   *  published, so this compile inlines the bodies and carries no file
   *  reference. Not Agent input, never persisted. */
  state_file_unavailable?: boolean;
  /** Driver-only inputs for reconstructing the held fold. */
  held_dreams?: LoopMemoryPatch[];
  held_sources?: RoundSources;
  held_before_count?: number;
  /** v4.1.5: the answered Operator Assistance exchanges the held round
   *  carries, in reference order. Resolved from the committed Vault records by
   *  the compiler; a missing or unreadable record fails the compile closed.
   *  A new round always compiles with none. */
  operator_assistance_request_ids?: string[];
  /** v4.1.5: the request being answered by this compile (respond/response
   *  recovery). It is appended to the referenced exchanges after the array and
   *  must already have a response record. Never Agent input. */
  pending_operator_assistance_request_id?: string;
}

export function makeLoopCompileRequest(
  overrides: Partial<LoopCompileRequest> = {},
): LoopCompileRequest {
  return {
    loop_id: "",
    round: 1,
    task: "",
    loop_objective: null,
    constraints_from_plan: [],
    verification_flags: [],
    attempt: 1,
    rejection_notice: "",
    ...overrides,
  };
}

/** v3.9.4: ID-level proof that the current prompt rendered every active
 *  normative object. This is an OUTPUT fact about one render — never an
 *  instruction for a later prompt and never an input to fact derivation.
 *
 *  `active` is the required set derived from the same `CanonicalLoopState`
 *  the renderer consumed; `rendered` is the union of the IDs the included
 *  sections declared; `omitted = active - rendered`. `complete` is false only
 *  when a normative ID was lost; prompt preparation then fails closed.
 *
 *  Ordering is deterministic: `active` by (kind rank, id), `rendered` sorted
 *  unique, `omitted` by id. */
export interface PromptCoverage {
  active: Array<{
    id: string;
    kind:
      | "constraint"
      | "criterion"
      | "finding"
      | "recovery";
  }>;
  rendered: string[];
  omitted: Array<{
    id: string;
    /** Every normative section is protected, so a normative omission can
     *  only be a renderer defect. Keeping a single reason prevents a defect
     *  from being disguised as a level/budget decision. */
    reason: "defect";
  }>;
  complete: boolean;
}

/** Immutable record of the exact prompt delivered for one round attempt. */
/** v4.1.1: the context boundary of one prompt delivery. The boundary decides
 *  prompt density (`fresh_invocation` → L2, `same_invocation` → L1,
 *  `same_round_retry` → L0); density never decides the boundary. LoopForge
 *  never derives it from token counts, compression events, provider summaries
 *  or cache state.
 *
 *  `fresh_invocation` means CLEAN CONTEXT: the host starts a NEW MODEL
 *  CONVERSATION with only this prompt, the loop/session identity and the
 *  committed/derived facts it carries; the previous transcript, tool logs and
 *  uncommitted reasoning are NOT part of it. It is not a new loop and not a
 *  workspace reset. Reasons: `first_round`, `agent_requested` (the previous
 *  committed evaluation carried `next_context: "fresh_invocation"`),
 *  `recovery_redo`, `rejection_escalation` and `invocation_recovery`.
 *
 *  What `fresh_invocation` clears is MODEL CONVERSATION STATE. It does NOT
 *  require the host to restart its process, MCP connection, tool services,
 *  installed skill files or workspace; a live host may keep those warm and
 *  holds the submissionHandle for this invocation's tool calls. LoopForge
 *  does not manage provider prompt/KV caches or implicit Agent habits and
 *  neither clears nor relies on them. A host's native memory (CLAUDE.md /
 *  AGENTS.md or provider memory) may exist in the new conversation; LoopForge
 *  neither clears nor depends on it.
 *
 *  `same_invocation` (`agent_continuation`) means the next round continues the
 *  current model conversation. It is what the Agent's committed
 *  `next_context: "same_invocation"` selects for a normal next round; a clean
 *  invocation is `next_context: "fresh_invocation"`.
 *
 *  `same_round_retry` (`enforcement_retry`) means IN-CONTEXT REPAIR: a retry
 *  below the repeated rejection escalation threshold. The host injects the
 *  rejection notice and the round gate's findings. If the invocation is
 *  gone, the host calls `loopforge_resume(loopId, invocationLost: true)`:
 *  LoopForge recompiles the SAME round/attempt (or the next round whose
 *  invocation disappeared) as `fresh_invocation / invocation_recovery`.
 *
 *  `rejection_escalation` means the same enforcement check has been rejected
 *  repeatedly; a new invocation breaks a potentially unproductive trajectory
 *  while the same logical round continues. The rejected posture is an
 *  observation of that attempt, not the current workspace.
 *
 *  `invocation_recovery` means the host declared the original invocation
 *  lost. It is a clean context compiled from committed facts; the host never
 *  starts a new round or attempt because of it.
 *
 *  The value is DERIVED by the compiler from compile inputs and committed
 *  facts. It is never submitted by the Agent and never re-derived by the MCP
 *  lifecycle; every response projects it from the committed PromptArtifact. */
export type PromptContextMode =
  | "fresh_invocation"
  | "same_invocation"
  | "same_round_retry";

/** Why the compiler selected the context boundary. It explains the selection;
 *  it does not replace the contextStrategy label (`clean context`,
 *  `in-context repair`, `clean context after restore`, `clean context
 *  repair`). Repeated same-check rejection escalation has its own reason,
 *  including when the current round is a recovered redo with a Recovery Brief.
 *  `invocation_recovery` is the cold-context replacement of an in-context
 *  retry whose invocation disappeared. */
export type PromptContextReason =
  | "first_round"
  | "agent_requested"
  | "agent_continuation"
  | "recovery_redo"
  | "enforcement_retry"
  | "rejection_escalation"
  | "invocation_recovery";

/** v4.0.5: the ONE runtime whitelist for context modes. The types above stay
 *  explicit string unions (the schema generator reads them); these arrays are
 *  the runtime legality boundary shared by the transaction decoder,
 *  committed-history validation and the MCP output schema. */
export const PROMPT_CONTEXT_MODES = [
  "fresh_invocation",
  "same_invocation",
  "same_round_retry",
] as const satisfies readonly PromptContextMode[];

/** v4.0.5: the ONE runtime whitelist for context reasons. See
 *  `PROMPT_CONTEXT_MODES`. */
export const PROMPT_CONTEXT_REASONS = [
  "first_round",
  "agent_requested",
  "agent_continuation",
  "recovery_redo",
  "enforcement_retry",
  "rejection_escalation",
  "invocation_recovery",
] as const satisfies readonly PromptContextReason[];

export function isPromptContextMode(value: unknown): value is PromptContextMode {
  return (PROMPT_CONTEXT_MODES as readonly unknown[]).includes(value);
}

export function isPromptContextReason(
  value: unknown,
): value is PromptContextReason {
  return (PROMPT_CONTEXT_REASONS as readonly unknown[]).includes(value);
}


/** v3.8.1: the artifact schema version lives next to the type it versions.
 *  The transaction envelope parser reads it, so the constant lives here rather
 *  than in the renderer.
 *
 *  v4.0.1: schema 7 removes the prompt-request effects. v4.0.2: schema 8 adds
 *  the derived context boundary and the optional Working Memory projection.
 *  v4.0.3: schema 9 adds the expanded Working Memory audit metadata. The
 *  Machine Evidence projection is rendered INTO the prompt text, not carried as
 *  a separate artifact field; the committed posture lives on the transaction
 *  result. v4.0.4: schema 10 renames the clean-context `contextMode` value to
 *  `fresh_invocation`. v4.0.5: schema 11 is ADDITIVELY extended — it adds the
 *  optional `currentUserInstruction` fact and the legal
 *  `invocation_recovery` reason. No required field was removed or renamed, so
 *  every 4.0.4 artifact still decodes; the shared decoder whitelists
 *  (`PROMPT_CONTEXT_MODES` / `PROMPT_CONTEXT_REASONS`) are the only legality
 *  boundary.
 *
 *  v4.0.6: schema 12 is a BREAKING shape break — the evaluation block renders
 *  `outcome` plus one claims channel and the contract coverage requirement,
 *  and the old `success` / `agent_stop_reason` / `contract_transition` /
 *  `tests_reported` paths are gone. Older artifacts
 *  are a HARD break — a round whose artifact does not parse is not committed
 *  history, and `legacyTransactionRounds` reports the loss rather than letting
 *  it vanish. There is no migration.
 *
 *  v4.1.1: schema 13 replaces the optional Working Memory projection with the
 *  `loop_memory` section (the committed Loop Memory every prompt renders), the
 *  per-round `submission_guidance` projection is gone, and the REQUIRED
 *  `invocationStartRound` fact is added. */
export const PROMPT_ARTIFACT_SCHEMA_VERSION = 17 as const;

/** 4.2.0. Issued only by a trusted local caller. A model's text is a relay. */
export interface SourceKey {
  source: string;
  messageId: string;
  revision: string;
}

export type InputRelation =
  | { kind: "new" | "unspecified" }
  | { kind: "supplement"; target: SourceKey }
  | { kind: "replace" | "withdraw"; target: SourceKey;
      range: { whole: true } | { partIds: string[] } };

/** B1 accepts text retained in this Vault. Part offsets are UTF-16 code
 * units in the unmodified original, end exclusive. */
export interface TrustedInput {
  sourceKey: SourceKey;
  requestId: string;
  original: string;
  parts?: { id: string; start: number; end: number }[];
  relation: InputRelation;
}

export interface ReceivedInput {
  localRef: string;
  receivedOrder: number;
  origin: "operator" | "unverified_relay";
  sourceKey?: SourceKey;
  requestId?: string;
  original: string;
  parts?: { id: string; start: number; end: number }[];
  relation: InputRelation;
}

export interface RoundSources {
  heldId: string;
  inputs: ReceivedInput[];
  /** Number of already received inputs at each Dream, in patch order.
   * Replay must never allow a citation to a later arrival. */
  dreamInputCounts: number[];
}

/** Independent of round acceptance, delivery to the model or business action. */
export interface IntakeReceipt {
  status: "stored" | "duplicate" | "not_received" | "unknown";
  localRef?: string;
}

export interface PromptArtifact {
  schemaVersion: typeof PROMPT_ARTIFACT_SCHEMA_VERSION;
  /** Digest of this held round’s ordered originals, independent of display. */
  inputDigest?: string;
  /** Round identity: `loop:<loopId>:round:<n>`. */
  roundId: string;
  /** The round number on its own, so a reader does not re-parse roundId. */
  round: number;
  attempt: number;
  /** The round this model invocation began at. `invocationStartRound
   *  <= round`; a fresh invocation starts at `round`. With `round` it states how
   *  long the invocation has lasted; it never triggers a boundary. */
  invocationStartRound: number;
  level: "l0" | "l1" | "l2";
  /** The context boundary of THIS delivery: a new model conversation or an
   *  in-context retry. It is not a host/tool restart; see PromptContextMode. */
  contextMode: PromptContextMode;
  contextReason: PromptContextReason;
  renderedPrompt: string;
  promptHash: string;
  stateHash: string;
  /** Present only for a prompt referencing a state file. SHA-256 of its
   *  UTF-8 reference path, a NUL separator and the exact rendered bytes.
   *  Detects a missing, moved or edited derived reference on redelivery.
   *  Never an input to memory, evidence, prompt identity or the gate. */
  stateFileDigest?: string;
  /** The id of the field-meaning table this prompt was built
   *  against. The host refreshes tools/list when it changes. */
  guidanceId: string;
  /** Section ids actually rendered, in render order. */
  sections: string[];
  /** Section ids the deterministic budget rule dropped. */
  droppedSections: string[];
  /** True when the PROTECTED sections alone exceeded the budget. Recorded so
   *  an over-budget prompt is visible rather than silently over-long. */
  protectedOverflow: boolean;
  /** The ceiling this render was measured against: the level's configured
   *  budget (`lN_max_chars`) minus the fixed footer, which is appended after
   *  budgeting because it is never dropped. Measured over the SAME region as
   *  `renderedChars`. */
  budget: number;
  /** Characters the budgeted region produced: the fixed header and the
   *  rendered sections — everything except the footer. NOT the full prompt
   *  length; `renderedPrompt` adds the footer on top. */
  renderedChars: number;
  /** v3.9.4: ID-level proof that every active normative object was rendered.
   *  Required: a schema-4 artifact without it is a hard break. */
  coverage: PromptCoverage;
  /** v3.9.6: compile diagnostics delivered with this exact prompt. Replaces
   *  the session-only `currentWarnings` mirror, so a held prompt remains
   *  self-contained across a restart. */
  warnings?: string[];
  /** v4.0.5: the trimmed host-provided user instruction THIS prompt carried,
   *  even when prompt de-duplication rendered no separate section. It is an
   *  audit fact about the invocation, not committed governance: it never
   *  becomes an objective/criterion/constraint, never enters
   *  `CompiledRoundFacts`, Loop Memory or a gate, and read views project it
   *  from here instead of keeping a second copy. */
  currentUserInstruction?: string;
  /** v4.1.5: the answered Operator Assistance exchanges THIS prompt carried,
   *  in reference order. They are the audit link from a committed round back
   *  to the Vault records; the records remain the authority. */
  operatorAssistanceRequestIds?: string[];
}

/** v4.1.7: how a dream's response is delivered. `delivery` affects ONLY the
 *  response shape; it never enters cognition, the held snapshot, the
 *  transaction identity or the prompt hash. */
export type DreamDelivery = "full" | "effect";

export interface LoopCompileResponse {
  status: AgentStatus;
  prompt: string;
  recompile_level: string;
  constraints_active: string[];
  constraints_retired: string[];
  loop_id: string;
  round: number;
  goal_id: string;
  loop_objective: LoopObjective | null;
  /** v2.3: Per-constraint lifecycle metadata for state file rendering. */
  constraint_metadata?: ConstraintMeta[];
  /** v2.5: Current round's agent trust score [0, 1]. Derived from verification
   *  flags: -0.15 per error, -0.03 per warn. Always 1.0 for round 1. */
  /** v2.5: Trust scores from the last 10 rounds, newest last. Empty for
   *  round 1. Reconstructed from vault entries — zero new persistence. */
  /** v4.1.4: derived per-criterion rows (Operator `verify_with` metadata and
   *  the latest Agent claim). Zero persistence — re-derived from committed
   *  rounds each round. */
  criterion_statuses?: CriterionStatus[];
  warnings: string[];
  error: string;
  /** v1.14: Content for the loop state file. Written by the caller
   *  (SessionManager or Runtime) to .loopforge/state/{loopId}-state.md.
   *  Present on every level when `state_file.enabled` (default true) —
   *  L0/L1/L2 all render it. Undefined only when the state file is
   *  disabled or the compile produced no prompt. */
  state_file_content?: string;
  /** Exact, hashed prompt record used by transaction replay and audit. */
  prompt_artifact?: PromptArtifact;
  /** v4.0.1: the compile facts the transaction stamps at commit. */
  compiled?: CompiledRoundFacts;
  /** v4.0.1: the immutable operator surface this compile used. */
  operatorAcceptance?: OperatorAcceptance;
  /** v4.1.7: optional sections the prompt budget truncated or dropped. A
   *  non-persisted compile fact used to decide whether a reduced delivery is
   *  safe (the prompt visibly lost content). */
  truncated_sections?: string[];
}

export function makeLoopCompileResponse(
  overrides: Partial<LoopCompileResponse> = {},
): LoopCompileResponse {
  return {
    status: AgentStatus.OK,
    prompt: "",
    recompile_level: "l2",
    constraints_active: [],
    constraints_retired: [],
    loop_id: "",
    round: 0,
    goal_id: "",
    loop_objective: null,
    constraint_metadata: [],
    warnings: [],
    error: "",
    state_file_content: undefined,
    prompt_artifact: undefined,
    ...overrides,
  };
}

/** Why a LOOP stopped — the LoopForge terminal reason (`loop_stop_reason` in
 *  read surfaces). For current evaluation commits it is a pure declaration
 *  mapping, never a machine verdict:
 *
 *    Agent outcome=success + should_continue=false → `completed`
 *    Agent outcome=blocked + should_continue=false → `blocked`
 *
 *  `completed` means the Agent's success stop declaration passed the round
 *  gate; it is NOT a machine verification verdict. `max_rounds`, `cancelled`
 *  and `stalled` are LoopForge's own events. `paused` exists in the type but
 *  a committed round never carries it; pause is a session status.
 *
 *  v4.1.7: `failed`, `incomplete` and `enforcement_terminated` were removed.
 *  No producer has emitted them since v4.1.4; a v2 store that contains one is
 *  corruption, never migrated history. */
export type StopReason =
  | "completed"
  | "blocked"
  | "cancelled"
  | "max_rounds"
  | "stalled"
  /** Loop was paused by user or signal. */
  | "paused";


// ── Enforcement Gate types (v1.13) ──────────────────────────────────────────

/** Result of round-boundary enforcement. Decides whether to accept the round
 *  or reject it (force the agent to redo the SAME round).
 *
 *  accept: round passes; proceed to next round as normal.
 *  reject: agent's self-evaluation or output is invalid; the agent receives
 *          a rejection prompt and must redo the same round. Round counter
 *          does NOT increment. There is no automatic termination. */
export interface EnforcementResult {
  action: "accept" | "reject";
  /** Human-readable reason for the enforcement decision. */
  reason: string;
  /** For reject: concrete instructions the agent must follow.
   *  Empty for accept and terminate. */
  fix_instructions: string;
  /** Which enforcement rule fired. Empty for accept.
   *  Used by callers to track consecutive rejections per-rule
   *  so unrelated rejections don't accumulate toward the max. */
  check?: string;
}

export function makeEnforcementResult(
  overrides: Partial<EnforcementResult> = {},
): EnforcementResult {
  return {
    action: "accept",
    reason: "",
    fix_instructions: "",
    check: "",
    ...overrides,
  };
}

export interface LoopTerminalEvent {
  /** v4.1.4: the last committed round's observation posture. null means there
   *  is NO committed posture to read (for example a loop cancelled before any
   *  round commit). It is never synthesized. */
  evidencePosture: EvidencePosture | null;
  /** The ONE terminal reason; `completed` is the Agent's success stop having
   *  passed the round gate, not a machine verdict. */
  stopReason: StopReason;
  /** The session's current round cursor (the round it is on or just
   *  finished). It is not a count of committed rounds. */
  roundCursor: number;
  /** Committed evaluation rounds on the current branch, derived from the same
   *  `loadCommittedHistory` window every read surface uses. Rollback
   *  directives are events, not rounds, and are not counted. */
  committedRounds: number;
  loopId: string;
  task: string;
  lastEvaluation?: SelfEvaluation;
}

export type LoopTerminalSink = (event: LoopTerminalEvent) => Promise<void> | void;

// ── Governance events (v4.0.9) ──────────────────────────────────────────────

/** Committed, append-only, loop-level decisions made by LoopForge itself.
 *  They are factual documents, never rounds: they do not advance the round
 *  cursor, do not enter the branch walker, and carry no EvidencePosture, raw
 *  observations or Agent report. */
export const GOVERNANCE_EVENT_SCHEMA_VERSION = 1 as const;

export type GovernanceEventKind =
  | "enforcement_rejected"
  | "cancelled";

export interface GovernanceEventBase {
  schemaVersion: typeof GOVERNANCE_EVENT_SCHEMA_VERSION;
  /** Content-addressed stable id. */
  eventId: string;
  /** Append-only sequence, independent of round numbers. */
  eventSequence: number;
  loopId: string;
  kind: GovernanceEventKind;
  /** Active branch at write time. */
  branchId: string;
  round: number;
  attempt: number;
  /** The rejected/cancelled held transaction, when one exists. Context only,
   *  never part of the event identity. */
  transactionId: string | null;
  /** Informational; ordering always uses eventSequence. */
  createdAt: string;
  /** Hash of the decision payload, excluding eventId/sequence/createdAt. */
  payloadHash: string;
}

export interface EnforcementRejectedEvent extends GovernanceEventBase {
  kind: "enforcement_rejected";
  /** Stable enforcement rule id; one attempt has at most one rejection. */
  checkId: string;
  reason: string;
  notice: string;
  /** Stable `f-` finding ids only. */
  findingIds: string[];
}

export interface CancelledEvent extends GovernanceEventBase {
  kind: "cancelled";
  sessionId: string;
  reason: "cancelled";
}

export type GovernanceEvent =
  | EnforcementRejectedEvent
  | CancelledEvent;

/** The compact terminal cause derived from the event log. Cancellation is
 *  the only committed terminal event; a held round may also stop. */
export interface TerminalGovernanceView {
  kind: "cancelled";
  stopReason: StopReason;
  checkId: string | null;
  reason: string;
  eventId: string;
  eventSequence: number;
  round: number;
  attempt: number;
}

// ── Gate findings (v1.6; v4.1.4 round gate) ──────────────────────────────────

/** A single finding raised by the round gate on a rejected/terminated
 *  attempt. Accepted rounds carry none. */
export interface VerificationFlag {
  /** info | warn | error — determines how aggressively the compiler reacts. */
  severity: "info" | "warn" | "error";
  /** Which SelfEvaluation field triggered this flag (e.g. "success"). */
  field: string;
  /** Check name for debugging / audit (e.g. "outcome_success_contradiction"). */
  check: string;
  /** Human-readable description of the inconsistency found. */
  detail: string;
  /** v3.8.1: the id this flag is ABOUT — a configured command id, an
   *  `cr-` id, or a workspace path. Optional: only checks with
   *  a concrete subject set it. Recurring-warning grouping keys on
   *  `(check, ref)` so it reports WHICH item keeps failing rather than
   *  re-parsing `detail` prose. */
  ref?: string;
}

export function makeVerificationFlag(
  overrides: Partial<VerificationFlag> = {},
): VerificationFlag {
  return {
    severity: "warn",
    field: "",
    check: "",
    detail: "",
    ...overrides,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// v3.8 — Agent report, contract items, machine observations, capability
//
// The boundary this version draws: an agent's self-report is a CLAIM and can
// never create a `verified` fact; a machine observation is a FACT and always
// exists once a provider is configured (unavailable/timeout/error/aborted are
// recorded, never silently filtered).
// ═══════════════════════════════════════════════════════════════════════════

/** Read-only replay/explain query. Supply at least one known key with a
 *  nonblank string. All fields match the same committed record exactly,
 *  without trimming, before paging. Never persisted. */
export interface HistoryFilter {
  /** Stable transaction ID of an evaluation or rollback directive. */
  transactionId?: string;
  /** Before/mid checkpoint, rollback target or committed rollback backup.
   *  Finding a backup grants no authority to restore it as a checkpoint. */
  checkpointId?: string;
  /** An explicit memory ID named by a patch, including display and transfer targets. */
  memoryId?: string;
  /** A submitted criterion claim, regardless of its declared outcome. */
  criterionId?: string;
  /** Command in the full committed after-phase observations, including failures. */
  commandId?: string;
  /** Exact workspace-relative path in the observed Git delta. */
  filePath?: string;
}

/** v4.1.4: ONE claim entry — an advisory `cr-` criterion claim. A claim NEVER
 *  verifies anything; only machine observation can. It is a declaration and
 *  is stored in the committed evaluation, never re-derived. */
export interface CriterionClaim {
  /** cr-XXXXXXXX criterion id. */
  id: string;
  outcome: "met" | "remaining";
}

/** v4.1.4: the ONE round-level evidence posture — a pure observation
 *  projection. It records what the machine observed in this round and never
 *  aggregates it into a success/coverage verdict.
 *
 *  The posture is DERIVED ONCE by the coordinator inside the committed
 *  transaction and then persisted with it. Every read surface (prompt, state
 *  file, replay, explain, audit, receipt, metrics, terminal) reads that one
 *  copy; none re-derives it. It is not a second factual source.
 *
 *  `unknown` never degrades to an empty result. */
export interface EvidencePosture {
  /** Logical round this posture describes. */
  round: number;
  /** Evaluation rounds carry observations; a rollback directive carries none. */
  kind: "evaluation" | "rollback";
  /** The committed Git delta boundary. `observed` means the before/after pair
   *  was comparable; `unknown` means Git participated but the boundary could
   *  not be compared; `not_applicable` means Git did not participate.
   *  `headMoved` is derived ONCE at commit from the before/after heads (`null`
   *  when either side is silent). */
  workspace: {
    status: "observed" | "unknown" | "not_applicable";
    changedPathCount: number;
    headMoved: boolean | null;
  };
  /** Stable order: kind (git, custom), then providerId. `command` providers
   *  are listed under `commands`, not here. */
  providers: Array<{
    providerId: string;
    kind: "git" | "custom";
    status: ObservationStatus;
  }>;
  /** Stable order: commandId. */
  commands: Array<{
    commandId: string;
    status: ObservationStatus;
    required: boolean;
    /** The process exit code when one was observed, else null. */
    exitCode: number | null;
    /** true: an entrypoint changed in this round (round-start drift ∪ the
     *  observed Git change set).
     *  false: every entrypoint resolves and was observably unchanged.
     *  null: no entrypoint resolves, or neither a round-start baseline nor a
     *  comparable Git boundary exists. Never treated as "unchanged". */
    entrypointChanged: boolean | null;
  }>;
  /** Info-only inter-round workspace drift declared as a fact. */
  interRoundDrift: InterRoundDrift;
  /** Entries hidden by the code caps. */
  omitted: {
    providers: number;
    commands: number;
  };
}

/** v4.0.9: three-state inter-round workspace drift fact. */
export type InterRoundDrift =
  | {
      status: "observed";
      previousRound: number | null;
      changedFiles: string[];
      changedFileCount: number;
    }
  | {
      status: "unknown";
      reason: "previous_after_missing" | "current_before_missing" | "boundary_unknown";
    }
  | {
      status: "not_applicable";
      reason: "first_round" | "recovery_baseline" | "rollback" | "git_not_observed";
    };

/** v3.8: Machine observation status. A configured provider always produces an
 *  observation — the failure modes are recorded, not filtered away.
 *
 *  Who reports what: `timeout` and `unavailable` are the runtime's own words
 *  for "the provider exceeded its deadline" and "the provider yielded
 *  nothing" (the collector synthesizes both, so a provider cannot hide a
 *  failure by returning nothing). `aborted` is what a PROVIDER reports when
 *  its own capture was aborted — a command killed mid-flight, say. A
 *  collector deadline aborts the capture AS a timeout, so the round records
 *  the runtime's measured cause, not the provider's. */
/** v3.9.7: the four-state progress verdict shared by every consumer.
 *  `not_applicable` = no progress-capable provider participated;
 *  `unknown` = a progress-capable provider participated but its signal could
 *  not be compared. Neither ever proves "no progress". */
export type ProgressState =
  | "changed"
  | "unchanged"
  | "unknown"
  | "not_applicable";

export type ObservationStatus =
  | "observed"
  | "passed"
  | "failed"
  | "timeout"
  | "unavailable"
  | "error"
  | "aborted";

/** v3.8: Common machine-observation fields. Observations are the factual
 *  record of what the machine saw; they are persisted with the round and are
 *  the only input that can create a `verified` fact. */
export interface MachineObservationBase {
  /** v3.9.1/v4.1.0: Git observations are schema 3 (complete boundary by
   *  content reference), command and custom observations remain schema 1. The
   *  persisted parser validates the version per kind; an unsupported pair is a
   *  hard break. The union keeps room for reporting older raw documents as
   *  legacy — no older version is ever decoded into a current observation. */
  schemaVersion: 1 | 2 | 3;
  providerId: string;
  kind: "git" | "command" | "custom";
  phase: "before" | "after";
  startedAt: number;
  finishedAt: number;
  status: ObservationStatus;
  /** Observation-local file list. NEVER the round change set:
   *  - git: the dirty display list at this boundary; the complete boundary is
   *    `data.fingerprints` and the round delta is derived from before/after;
   *  - command: always empty; entrypoints live in `data.entrypointFiles`;
   *  - custom: provider-defined display metadata. */
  files: string[];
}

/** v3.9.1/v4.1.0: the Git observation's data schema. Version 1 was the
 *  dirty-files-only shape; version 2 inlined the complete workspace boundary;
 *  version 3 persists only the immutable boundary object reference. */
export const GIT_OBSERVATION_SCHEMA_VERSION = 3 as const;

export interface GitObservationData {
  /** Paths dirty relative to HEAD at this boundary. Informational only; the
   *  round's change set is derived from `fingerprints`, never from this list. */
  dirty: string[];
  /** Every tracked path plus every non-ignored untracked path at this
   *  boundary. Value: a content/type fingerprint.
   *  - regular file: `<mode>:<sha256>`
   *  - symlink: `link:<sha256(target text)>`
   *  - gitlink (submodule): `gitlink:<index commit sha>`
   *  - other directory: `dir:<mode>`
   *  - absent: `missing`
   *  - unreadable: `unreadable:<mode>`
   *  The delta is the union-key comparison of the before/after maps. */
  fingerprints: Record<string, string>;
  head?: string;
  /** Explicit coverage statement. Gitignored paths and submodule contents are
   *  NOT enumerated; the filesystem entrypoint-trust baseline independently
   *  covers entrypoints. */
  coverage: "tracked_and_non_ignored_untracked";
  /** v4.1.0: the content-addressed boundary object hash. Set whenever a
   *  boundary store was available at capture; a persisted observation keeps
   *  only this reference (and lazily resolves `fingerprints` through it). */
  boundaryHash?: WorkspaceBoundaryHash;
}

export interface GitObservation extends MachineObservationBase {
  kind: "git";
  data: GitObservationData;
}

export interface CommandObservationData {
  commandId: string;
  argv: string[];
  cwd: string;
  /** sha256 of the normalized command configuration at capture time. */
  configHash: string;
  required: boolean;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  /** Why a non-passed observation did not pass (e.g. "ENOENT", "cwd leaves
   *  the workspace"). Free text for the audit trail — never a verdict. */
  failureDetail?: string;
  /** sha256 over the FULL stdout stream — never the truncated excerpt. */
  stdoutSha256: string;
  /** sha256 over the FULL stderr stream. */
  stderrSha256: string;
  stdoutExcerpt: string;
  stderrExcerpt: string;
  truncated: boolean;
  /** Workspace-relative files the command depends on: the script it names
   *  on its own command line, plus package.json for a package manager.
   *  v4.1.4: an after-phase observation also keeps an entrypoint that existed
   *  at the trusted round start but was deleted during the round, so the
   *  posture's `entrypointChanged` reports the deletion as a change. */
  entrypointFiles: string[];
}

export interface CommandObservation extends MachineObservationBase {
  kind: "command";
  data: CommandObservationData;
}

/** v3.9.9: the normalized identity of the evidence range a progress fact
 *  covers. `domain/object/scope` is a logical identity, not a file path:
 *  matching is exact — no wildcards, no normalization, no subset inference —
 *  and `version` must be equal because a different version means the
 *  provider's fingerprint semantics changed. */
export interface ProgressCoverage {
  /** Evidence domain, e.g. "workspace". */
  domain: string;
  /** Object/rule inside the domain, e.g. "git-motion". */
  object: string;
  /** Normalized coverage identity, e.g. "tracked_and_non_ignored_untracked". */
  scope: string;
  /** The provider's own evidence semantics version. */
  version: number;
}

export interface CustomObservation extends MachineObservationBase {
  kind: "custom";
  /** Provider-defined display data. It is a report, not a progress fact:
   *  only Git workspace progress participates in stall rules. */
  data: Record<string, unknown>;
}

export type MachineObservation =
  | GitObservation
  | CommandObservation
  | CustomObservation;

/** v3.8: Static, policy-derived verification capability. A pure function of
 *  policy — no probing, no filesystem, no provider registry — so it can be
 *  hashed into stateHash and reproduced by replay/audit from committed facts.
 *  Provider REGISTRATION is code state and is deliberately excluded; it is
 *  reported as an unhashed readiness diagnostic instead. */
export interface ConfiguredCapability {
  schemaVersion: 1;
  providers: Array<{ providerId: string }>;
  commands: Array<{
    commandId: string;
    enabled: boolean;
    phase: "after" | "both";
    required: boolean;
    configHash: string;
  }>;
  /** policy.evidence.providers is non-empty. */
  observationConfigured: boolean;
  /** At least one enabled, after-capable command. */
  verificationConfigured: boolean;
}

/** v3.8: Live observation capability. Rendered only — never hashed, never
 *  persisted independently of the observations it is derived from.
 *  v4.1.4: `status` is null when the observations carry none for this entry:
 *  unknown, never `unavailable` (which a capture must actually report). */
export interface ObservedCapability {
  providers: Array<{ providerId: string; status: ObservationStatus | null }>;
  commands: Array<{
    commandId: string;
    status: ObservationStatus | null;
    configHash: string;
  }>;
}

/** v3.8: The single capability fact a prepared round returns — the union of
 *  the two halves, split so that only the POLICY half is hashable.
 *
 *  `ConfiguredCapability` is a pure function of policy and feeds
 *  `stateHash`/`promptHash`; `ObservedCapability` carries live statuses and is
 *  rendered only. `provider.available` is provider-REGISTRY state (code, not
 *  policy) and therefore never enters the hash either — it is reported here and
 *  by `doctor`. Every surface that speaks about capability (MCP start / next /
 *  status, the warning list) calls this one function, so they cannot drift
 *  apart — and none of them carries a second copy of the fact. */
export interface EvidenceCapability {
  schemaVersion: 1;
  providers: Array<{
    providerId: string;
    /** A factory for this name is registered in this runtime. */
    available: boolean;
    /** The provider's latest observed status; null when it has not been
     *  observed (unknown — not `unavailable`). */
    status: ObservationStatus | null;
  }>;
  commands: Array<{
    commandId: string;
    enabled: boolean;
    phase: "after" | "both";
    configHash: string;
    /** Enabled and after-capable — i.e. usable as machine evidence. */
    ready: boolean;
  }>;
  verificationConfigured: boolean;
  /** Human-readable capability gaps (the same text start/resume/status show). */
  warnings: string[];
}

// ── v3.8: MCP tool error codes ──────────────────────────────────────────────

/** v3.8: The STABLE error codes every tool answers with. A client can branch
 *  on these; the human sentence rides in `ToolError.message` and never doubles
 *  as the code.
 *
 *  - `evaluation_invalid` / `policy_invalid` — a payload or configuration
 *    defect; the same submissionHandle may be retried.
 *  - `projection_incomplete` — a code defect in the prompt projection: an
 *    active normative ID was not rendered, so no prompt is delivered. Not
 *    retryable by the agent.
 *  - `submission_handle_required` — the handle is missing or structurally
 *    malformed. The same call may be retried after obtaining the current
 *    handle from `loopforge_status` (live session) or `loopforge_resume`
 *    (lost prompt or no live session).
 *  - `submission_handle_mismatch` — the handle no longer names the held
 *    attempt. A `next`/`recover` submission returns the held prompt with a
 *    warning and `ok: true` when one exists so the agent can recover the
 *    response it missed; with no held prompt, or for `checkpoint`, it is
 *    this stable error.
 *  - `session_not_found` / `state_unavailable` — the named session or read
 *    model is not there.
 *  - `invalid_argument` — the request itself is malformed at the tool boundary.
 *  - `loop_already_running` / `lease_conflict` — a state condition, not a
 *    defect.
 *  - `assistance_invalid` — an operator-assistance payload is malformed; the
 *    same held handle may retry with a corrected payload.
 *  - `assistance_pending` / `assistance_request_mismatch` /
 *    `assistance_not_pending` / `assistance_already_answered` /
 *    `assistance_response_conflict` / `assistance_limit` /
 *    `assistance_unavailable` — operator-assistance state conditions. They are
 *    never retryable with the same payload; the detail routes the Agent to
 *    `loopforge_resume`, `loopforge_operator_assist`, or `loopforge_stop`. */
export type ToolErrorCode =
  | "evaluation_invalid"
  | "policy_invalid"
  | "projection_incomplete"
  | "session_not_found"
  | "submission_handle_required"
  | "submission_handle_mismatch"
  | "state_unavailable"
  | "invalid_argument"
  | "assistance_invalid"
  | "assistance_pending"
  | "assistance_request_mismatch"
  | "assistance_not_pending"
  | "assistance_already_answered"
  | "assistance_response_conflict"
  | "assistance_limit"
  | "assistance_unavailable"
  | "loop_already_running"
  | "lease_conflict"
  | "start_failed"
  | "loop_exists"
  | "legacy_history"
  | "operator_acceptance_conflict"
  | "recovery_invalid"
  | "recovery_disabled"
  | "recovery_unavailable"
  | "checkpoint_invalid"
  | "checkpoint_unavailable"
  | "checkpoint_failed"
  | "checkpoint_limit"
  | "restore_failed"
  | "restore_pending"
  /** Invalid memory patch, recompile failure or unsuccessful save. */
  | "dream_invalid"
  /** These state conditions were already produced by `AdvanceResult`; they were missing
   *  from the wire error vocabulary. All are state conditions, never payload
   *  defects. */
  | "governance_write_failed"
  | "governance_attempt_already_decided"
  | "loop_already_terminal"
  /** A held-prompt recompile (dream, instruction-only next) met
   *  a held round that is already committed on its branch — a crash landed
   *  between the Vault commit and the session save. A state condition, never
   *  retryable with the same handle: `loopforge_resume` reconciles it. */
  | "round_already_committed"
  /** v4.1.7: the loop directory belongs to an older store schema. Never
   *  migrated or read; start a new loop. */
  | "legacy_store"
  /** v4.1.7: physical history storage is missing, inconsistent or changed
   *  while reading. Never retryable with the same payload. */
  | "storage_corruption";

/** v3.8: The structured error inside the uniform `{ok: false}` envelope. */
export interface ToolError {
  code: ToolErrorCode;
  /** Human-readable cause. Never the code. */
  message: string;
  /** Whether the fix is a corrected payload the agent may resend. */
  retryable: boolean;
  sessionId?: string;
  /** v4.0.0: the current held handle, when one exists, so the caller can
   *  re-anchor without reconstructing it. */
  submissionHandle?: SubmissionHandle;
  details?: Record<string, unknown>;
}

// ── Factory helpers ─────────────────────────────────────────────────────────
