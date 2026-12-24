# Recovery, Context, and Read-Only Views

This reference explains concepts and flows. The live prompt, its `guidanceId`,
the `tools/list` schema, and the MCP server instructions are authoritative for
applicability, legal shapes, real ids, limits, and usable commands. This file
is not a second rule set.

## Current work and originals

Use `loopforge_status` with the durable `loopId` and `view` set to `current`,
`inputs`, `memory` or `history`. Check `current` for the held round and
observations. Use `inputs` for exact texts and withdrawals. A relayed sentence
cannot sign its own revision. Use `memory` for linked versions of a note and
`history` for committed reports. Only cite returned references. When saving
a Dream, set `sources` on individual upserts to cite already visible input,
observation or memory version references. All four views return `items`.
Follow `nextCursor` with the same selectors and `cursor` until complete.
For large records, join `fragment.json` in order through `fragment.final`
and parse that JSON once. Restart the query on `cursor_expired`. A stored input and a prepared prompt are separate
from the external effect of a command. Confirm business actions at their source.

## Agent recovery

The original operator task remains available at `#original-operator-task` in the state file. A recovery directive identifies a pre-restore backup. See the package manual under “Recovery backup and limits” for local export and drift handling.

The Agent may deliberately abandon the current branch by submitting a
top-level `recovery` instead of an `evaluation`, using the current
`submissionHandle`. The live tool schema states the required fields. LoopForge
never selects a target or restores the workspace on its own: only this explicit
request starts a restore.

Recovery is an action, not an evaluation. It is not a success claim, and the
target is recovery material rather than proof of progress. LoopForge commits
the rollback directive, executes the restore itself, verifies the complete Git
boundary, branch, index and recorded HEAD, then compiles the redo prompt. A failed restore
leaves the directive pending and the session stalled; `resume` retries the same
directive. A restore is not round progress and never counts as command
evidence.

A recovery request must carry an upsert-only `memory_patch` (`{}` means no new
recovery cognition). It commits atomically with the directive and is visible
only on the new child branch; a `remove` operation is rejected. The directive
records the Agent's reason, the
target, machine-observed skipped files, abandoned rounds, the carried memory
entries, and the transaction binding. It does not copy approaches, assumptions,
or reported discoveries: those were declarations, and the abandoned branch is
fenced off.

When a recovery occurs, read the protected Recovery Brief and the current
prompt. Do not restore the workspace yourself: LoopForge already did, and
running git reset/stash/checkout would move outside the verified target. The
redo prompt is compiled from the verified post-restore baseline; submit its
work and evidence with the new `submissionHandle` returned with it. Do not
repeat a failed approach without addressing its cause. If a lesson from the
abandoned branch still matters, write it into Loop Memory with `memory_patch`
in the redo round; declared constraints can be stated again in that round's
evaluation. Operator criterion bindings are unchanged by recovery.

## Workspace checkpoints

A workspace checkpoint is recovery material, not history. Its authority is the
`CheckpointRef` inside a transaction snapshot; the content-addressed manifest
and blobs hold only what HEAD cannot reproduce.

- The before-image is captured automatically when a round is prepared.
- `loopforge_checkpoint` creates an explicit mid-round savepoint. The call is
  the Agent's decision that this state is worth restoring to.
- A checkpoint creates no round, no commit, and no progress. It is visible as a
  recovery target only through the held transaction's ref list.
- A successful checkpoint leaves the `submissionHandle` unchanged.
- Checkpoints never feed Canonical State, prompts, progress, or any decision.

The live tool schema and migration rules own idempotence, caps, and manifest
validation. Do not infer them from this concept page.

## Context boundary and prompt density

Every prompt's header declares `contextMode`, `contextReason`, and a strategy
label. The context boundary decides density; density never decides the boundary.
Read the live values; do not infer them from prompt size or an older transcript.

- Every continuing round states `next_context`; a stopping round omits it.
- `fresh_invocation` (L2) starts a new model conversation. The Agent chooses it
  with `next_context: "fresh_invocation"`; the first round, a committed recovery
  redo and a host-declared lost
  invocation are fresh regardless. It receives the current L2 action prompt;
  prior transcript and uncommitted reasoning do not carry.
- `same_invocation` (L1) continues the current conversation for the next
  round. Governance renders as the complete set of active ids plus a pointer to
  the state file; hard constraints stay inline.
- `same_round_retry` (L0) is in-context repair after a rejection. It carries the
  rejection notice and findings; governance stays id-and-pointer.

`next_context` controls transcript continuity, not Loop Memory. Loop Memory is
the Agent's selective cognition for every later round, whether the conversation
continues or starts clean. Before choosing a fresh invocation, preserve useful
judgment that cannot be recovered from the workspace or committed facts in
`memory_patch`. A continuing invocation may be compressed by its host/provider;
LoopForge cannot observe what transcript details remain.

LoopForge never reads token counts, compression events, provider summaries, or
cache state. A fresh invocation is not a host-runtime restart and not a
workspace reset. If the invocation that received an in-context prompt is gone,
the lifecycle owner calls `loopforge_resume(loopId, invocationLost: true)`.
LoopForge recompiles the
SAME round and attempt as a cold-context prompt. After compaction, read the current work with
`loopforge_status(loopId, view="current")` and recover the handle with
`view="handle"`. Repeated rejections keep the same conversation. When offered,
`loopforge_restart_held` opens a new one for this same held attempt.

New memory starts shelved. Use `view="memory"` for the directory, then
`memoryId` for a body or `section="revisions"` with that ID to inspect
earlier versions. Use `expand` for persistent display or `shelve` to hide.
A continuing evaluation can use `show_next` for the direct successor.
For an independent opening only, choose `opening.scope` of `held` in a Dream
or `successor` in a continuing evaluation. Both can use `request` when the
current source provides trusted request identity. Select ordered `items`
with a memory ID, an existing observation ref or a pending change checkpoint.
Use `view="current"` to recover work without a write. Use `view="explain"`
with `section="delivery"` and `deliveryRef` for the work prompt's actual
choices. A compiled prompt carries no proof of host receipt.
Check `section="links"` with a memory ID for exact watch registrations.
Only a `through` value returned by `section="changes"` for a given watch
can advance its `seen` position. Reading does not acknowledge changes.
The derived state file carries only its summary, alongside governance,
claim and binding metadata, evidence, recovery, invocation, capabilities,
findings and current operator assistance.

The optional `currentUserInstruction` on `loopforge_next` / `loopforge_resume`
is invocation input: it is rendered in the prompt and recorded in that prompt's
artifact, and never rewrites the task, objective, criteria, constraints, or
goal identity. Omitting it makes the prompt say it was not provided; never
infer it from an old task or transcript.

## Read-only views

Use these to inspect, never to advance:

- `loopforge_status` `view: "session"`: live session status, current round, the
  current held `submissionHandle`, evidence posture, checkpoints, capability,
  the current `guidanceId`, and the latest committed receipt. Accepts the live
  `sessionId` or durable `loopId`. A persisted STOPPED loop is readable by
  `loopId` without resuming. A running/paused/stalled loop without a live
  session requires the lifecycle owner to resume. Status never returns the held prompt.
- `loopforge_status` `view: "loop"`: committed health counts.
- `loopforge_status` `view: "all"`: every persisted loop summary, plus
  `unreadableLoops` (legacy or corrupt directories, reported but never
  migrated or hidden).
- `loopforge_status` `view: "handle"`: the minimal re-anchor for an agent that
  still holds the prompt but lost the `submissionHandle`. Returns the identity,
  session status, current handle (or the reason it cannot be used) and the next
  step; it computes no metrics, receipts, workspace observation or history
  narrative and never writes.
- `loopforge_status` `view: "audit"`: end-of-loop record integrity, per-round
  facts, operator-assistance exchanges, command failures and entrypoint changes.
- `loopforge_status` `view: "explain"` with `loopId` and a positive `round`
  lists committed patch IDs, including dreams, and that round's reports,
  observations, exchanges and recovery details. The objective and terminal
  state remain loop-wide. Omit `round` and `filter` for the whole timeline.
- `loopforge_replay` lists compact committed positions. Set `detail=true`
  for the retained report, blocker, observations and memory operation IDs.
  An upsert can repeat unchanged text. Use `view="memory"`, `memoryId` and
  `section="revisions"` for memory text.

Replay and Explain return `items`. Distinguish evaluations, rollbacks,
legacy rows and loop-wide facts by `kind`. Keep the original query and
pass `nextCursor` as `cursor` while present. For large items, join each
`fragment.json` through `final=true` before parsing. If the cursor expires,
start again on the new snapshot. Check `gaps` even on the final page.

For a targeted read, see the `filter` fields in the live schemas for replay
and explain. Both query the same committed branch before paging.

The optional `.loopforge/state/<loopId>-state.md` is derived and regenerable.
Read it when the prompt points to it, but never treat it as a second source of
truth. Agent reports remain claims. The prompt header shows a prefix of the
file's state hash. After an applied Dream delivered as `effect`, use the
returned `stateHash` instead of the old header. On a mismatch read
`loopforge_status(loopId, view="current")`. Only the lifecycle owner can
republish the held state. Status is read-only.

## Operator assistance and delegation

`loopforge_operator_assist` is always available. Use `operation="request"` when
you are blocked by information, a decision, or an external fact the workspace
and committed history cannot resolve: it records the question and pauses the
held round. Ask that question in conversation, then call
`operation="respond"` with the operator's actual answer. Respond recompiles the
SAME round/attempt and returns a new handle. The answer is operator-provided
guidance (relayed by you; not machine-verified), not a permission, not machine
evidence and not Loop Memory; you decide whether to use it. The state file
renders the full exchange with provenance. The work prompt includes the answer.
A later round does not carry the answer; save a durable lesson with
`memory_patch` if needed.

Delegation does not create another LoopForge mode. Give each worker a
self-contained subtask and hard constraints, then place the result in the
evaluation's worker-results field. The result is saved with the committed
transaction as an audit report. Record durable findings in Loop Memory.
Worker outcomes cannot edit the global requirements.
