# Recovery, Context, and Read-Only Views

Use the live prompt, `tools/list` and MCP server instructions for current
fields, limits and commands. Standalone clients can check `guidanceId` in
result metadata. A controlled host manages the work version.

## Current work and originals

Use `loopforge_status` for the active loop. Supply the durable `loopId` only in standalone mode. Select the smallest view
that answers your question. An ordinary read cannot submit work.

| Question | Read |
| --- | --- |
| What is in focus? | `view="current", select="focus"` for explicitly selected requests and other updates. Continuing obligations may be omitted. An empty selection never means the task is complete. |
| What does this supplement refer to? | If `supplementOf` is present, use `view="inputs", select="read", refs=[supplementOf]`. Check the original's current positions before acting. |
| What was the initial task? | `view="inputs", select="initial"` for original operator acceptance. For a task slice add `excerpt: {ref, start, end}` using the returned `initialRef` and original UTF-16 offsets, end exclusive. |
| Which originals are available? | `view="inputs", select="directory"` for identities, scope, positions and render choices without bodies. A pointer never revokes a rule. |
| What is still in force after compaction? | `view="current"` gives an index. Add `select="task"` for acceptance and changes, or `select="details"` for active parts, withdrawals, observations and pending openings. Check prior-branch permissions again before acting. |
| Which input changed? | `view="inputs", select="active"` for current parts and direct edits. `earlierRetiredParts` counts folded parts. Omit the selector for the full chain. |
| What was said exactly? | `view="inputs", select="read", refs=[...]` with `incoming.localRef` from the receipt or an exact directory reference. Several inputs can share an `origin`. Check `unresolved` and each `positions` status. A whole original can include retired parts. An `unverified_relay` cannot authorize an action. |
| Which original supplied this text? | Add `partId` with one input ref. Use a `snapshotRef` from `current` with `select="focus"` to pin the read. Refresh that read on expiry. A shared body applies independently to each occurrence. |
| Is a surviving part still binding? | Check `scope`, `inactiveBy` and `requiresRevalidation`. Reference material and parts outside their request scope are for review only. Focus and age never revoke a requirement. |
| What actually ran? | `view="history", refs=[...]` for exact observation, report or transaction references. Inspect command output and any truncation. |
| Which recorded conditions agree? | `view="history", select="compare"` with any of `basis`, `previous` and `current`. Use exact observation references for the latter two. A basis can be `{"kind":"input","ref":"…","partId":"…"}`, `{"kind":"initial"}` or an exact observation, memory version or report. Check `fields` and the separate provider labels in `dimensions`. Missing labels and different providers cannot establish agreement. Check gaps. |
| Did the last submission commit? | `view="session"` exposes `last_submission`. Compare the round and attempt, then check the committed record. A prepared prompt cannot confirm an external delivery. |

Follow `nextCursor` using the same selectors and `cursor`. Join each
`fragment.json` in offset order through `fragment.final`, then parse once.
On `cursor_expired`, discard the partial result and start again. Check
`gaps` even on the final page.

When a tool offers no retained reference, a short Dream can preserve an
authorized excerpt, its limits and a way to reproduce it. It remains an
author account. A newly written entry does not date the original result.
A pointer can require a new workspace or a fresh provider check.

## Agent recovery

Recovery changes files. For a missing transcript or handle, use the
[context routes](#context-boundary-and-prompt-density) instead.
Check acceptance in `view="current", select="task"`. Inspect checkpoint IDs
in `view="session"` or the `loopforge_checkpoint` receipt. For older visible
rounds, read `view="history", select="timeline", detail=true`. Choose a
`before` or `mid` record and copy `checkpoints[].checkpoint_id`. A directive's
`backupCheckpointId` is for lookup and export only.

The Agent may deliberately abandon the current branch by submitting a
top-level `recovery` instead of an `evaluation`. The live tool schema states the required fields. LoopForge
never selects a target or restores the workspace on its own: only this explicit
request starts a restore.

Recovery is an action, not an evaluation. It is not a success claim, and the
target is recovery material rather than proof of progress. LoopForge commits
the rollback directive, executes the restore itself, verifies the complete Git
boundary, branch, index and recorded HEAD, then compiles the redo prompt.
If preflight rejects the target, inspect the available checkpoints. If the
session is `stalled` with a pending directive, preserve any intervening work
and have the lifecycle owner inspect the workspace and resume the same
directive. Do not submit another recovery. A restore never counts as command
evidence or round progress.

A recovery request may include an upsert-only `memory_patch`. Omit it for no changes.
It commits atomically with the directive and is visible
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
work after checking the new baseline. Do not
repeat a failed approach without addressing its cause. If a lesson from the
abandoned branch still matters, write it into Loop Memory with `memory_patch`
in the redo round. Operator requirements and criterion bindings remain
unchanged. Recheck external state because a workspace restore cannot undo
an action already performed outside the workspace.

## Workspace checkpoints

A workspace checkpoint is recovery material, not history. Its authority is the
`CheckpointRef` inside a transaction snapshot; the content-addressed manifest
and blobs hold only what HEAD cannot reproduce.

- The before-image is captured automatically when a round is prepared.
- `loopforge_checkpoint` creates an explicit mid-round savepoint. The call is
  the Agent's decision that this state is worth restoring to.
- A checkpoint creates no round, no commit, and no progress. It is visible as a
  recovery target through transaction references on the visible branch.
- A checkpoint leaves the work version unchanged.
- A savepoint records no progress. A redo prompt may describe a verified restore.

Use a returned `checkpointId` as `recovery.target_checkpoint_id`. A round
number or a backup reference alone cannot select a recovery target.

## Context boundary and prompt density

Read `contextMode` and `contextReason` from the result when available.
The host applies the requested boundary. A `Held update` can keep the
opening's L2 label. Continue in place. Read `current` with `select="handoff"`
for the direct predecessor's report when applicable. During a retry, use
`select="details"` for the rejection details.

| Situation | How to continue |
| --- | --- |
| Conversation was compressed | Keep working. Consult `current` if orientation is missing. Compression alone needs no resume or new round. |
| Conversation actually disappeared | The lifecycle owner uses `loopforge_resume(loopId, invocationLost: true)` to rebuild the held work. |
| Next round should start fresh | Choose `next_context="fresh_invocation"` in a continuing evaluation. Choose `same_invocation` to retain the conversation. |
| A required check rejected completion | Read the findings, inspect files and repair the same round with its updated attempt. Previously applied Dreams survive. |

A clean conversation keeps the workspace. Earlier tool outputs and the
prior transcript are outside that new conversation. If the live session has
ended, the lifecycle owner must resume by durable `loopId`.

## Memory selection

New entries start shelved. Omit `id` to create one and use the returned ID to edit. Use `loopforge_status` with `view="memory"`.
Read the directory or use `search` for a short excerpt per case-sensitive literal hit.
Pass `memoryIds` as an array for one or more current texts in order. The
first page can include `readCurrentExample`. Start a fresh query without
the previous cursor or search. With one ID add `versionRef` to inspect that
version, or `section="revisions"` for history. Use `section="all"` alone
for all current bodies. Compare a claim to its cited input or
observation. The round on an entry dates the edit, not the event described.

Use `loopforge_dream` to save a provisional finding during a long attempt.
This hosted call saves a question for a fresh conversation in this round.
A retry in the same conversation keeps the selection pending.
Standalone clients add their current `submissionHandle` alongside `memory_patch`.

```json
{
  "memory_patch": {
    "upsert": [{"id":"import-order","text":"The second import path still duplicates rows. Check whether the callback fires twice."}],
    "opening": {"scope":"held","items":[{"kind":"memory","memoryId":"import-order"}]}
  }
}
```

- Add `sources` to an upsert to cite known input, observation or memory
  version references. Keep file paths in the entry text. An invalid citation
  identifies the index to fix. Dream defaults to a short change receipt when safe.
  Request `delivery="full"` for the full prompt. Standalone clients adopt the new
  handle for an applied change. A `no_effect` result keeps the prior one
  and returns neither a new prompt nor a delivery mode.
- In `section="revisit"`, `earlierText=true` means the review mark predates the
  current text. Pass the row's `id` in `memoryIds` and its `mark.markedAt` as
  `versionRef` to read what you marked. Omit `versionRef` for the current text.
  `inheritedSources` lists citations chosen for earlier text.
  Check them before relying on the revised claim. An exact version read
  flags those links with `selectedForEarlierText`. Repeating `mark` moves
  only the mark. To reselect sources, supply them with the upsert.
- In `view="current", select="draft"`, `editedHere` reflects actual changes.
- Use `memory_patch.show_next` for shelved IDs in a continuing evaluation for the direct successor even
  when the conversation continues. Use `display: [{id: "plan", expanded: true}]`
  for persistent display, `false` to shelve and `remove` for intentional removal.
- To review an initial task excerpt, select `{kind:"initial", excerpt:{ref,start,end}}` in `opening.items`. This adds visibility only.
- Choose an `opening` for a fresh conversation. Use scope `held` in
  Dream, `successor` in a continuing evaluation, or `request` in either when
  a trusted request is active. The selection itself never starts a session.
- To reopen an original, put `{"kind":"input","ref":"<localRef>","partId":"<partId>"}`
  in `opening.items`. Copy both values from one surviving named part in
  `view="inputs", select="active"`. The text opens in place with its scope
  intact. If deferred by budget, use the exact read route above.
- Use `section="changes"` with `sourceRef` from a trusted input to inspect
  additions and revisions in receipt order.
- A fresh conversation can omit selected notes for lack of space. Use the
  suggested `memoryIds` read for their current text. To find all missing
  references, check `displayGaps` in `view="current", select="draft"`.
  The directory can also help you rediscover earlier methods or open questions.
  In standalone MCP check
  `view="explain", section="delivery"` with the returned `deliveryRef` and
  one ID in `memoryIds` or `sourceRef`. A compiled plan records what was
  rendered. Only a trusted host can confirm the opening.
- On a continuation or retry, an `unchanged` line keeps the address of
  optional background. Read it with `view="inputs", select="read"`, one
  `refs=[localRef]` and its `partId` whenever the detail matters. A live
  `deliveryRef` can pin that read. The host handles delivery receipts.
- The compact notice contains no source bodies. Follow relevant cautions
  before acting on older information. Use `view="memory", section="revisit"`
  for marked versions or `view="current", select="draft"` for saved edits.

## Read-only views

Use these to inspect, never to advance:

- `loopforge_status` `view: "session"`: live session status, current round, evidence posture, checkpoints and the latest committed receipt. Standalone clients also receive the current `submissionHandle` and `guidanceId` and can supply the live
  `sessionId` or durable `loopId`. A persisted STOPPED loop is readable by
  `loopId` without resuming. A running/paused/stalled loop without a live
  session requires the lifecycle owner to resume. Status never returns the held prompt.
- `loopforge_status` `view: "loop"`: committed health counts.
- Standalone `loopforge_status` `view: "all"`: every persisted loop summary, plus
  `unreadableLoops` (legacy or corrupt directories, reported but never
  migrated or hidden).
- Standalone `loopforge_status` `view: "handle"`: the minimal re-anchor for an agent that
  still holds the prompt but lost the `submissionHandle`. Returns the identity,
  session status, current handle (or the reason it cannot be used) and the next
  step; it computes no metrics, receipts, workspace observation or history
  narrative and never writes.
- `loopforge_status` with `view="history"` reads round reports. Supply `loopId` only in standalone mode.
  Use `round` or exact `refs` for specific records. Add `select="timeline"`
  for compact positions including rollbacks, optional inclusive `start` and
  `end`, and `detail=true` for retained reports, observations and memory IDs.
  Use `select="compare"` to compare a basis and observations.

Standalone diagnostics

- `loopforge_status` `view: "audit"`: end-of-loop record integrity, per-round
  facts, operator-assistance exchanges, command failures and entrypoint changes.
- `loopforge_status` `view: "explain"` with `loopId` and a positive `round`
  lists committed patch IDs, including dreams, and that round's reports,
  observations, exchanges and recovery details. The objective and terminal
  state remain loop-wide. Omit `round` and `filter` for the whole timeline.

An upsert can repeat unchanged text. Use `view="memory"` with a single ID in
`memoryIds` and `section="revisions"` for its history. Omit `section` for current text.

Timeline and Explain return `items`. Distinguish evaluations, rollbacks,
legacy rows and loop-wide facts by `kind`. Use the same cursor and fragment
procedure as for [current work](#current-work-and-originals).

For a targeted read, see the `filter` fields in the status schema for timeline
and explain. Both query the same committed branch before paging.

The optional `.loopforge/state/<loopId>-state.md` is derived and regenerable.
Consult it when useful. Agent reports remain claims. If it may be stale, use
`loopforge_status(view="current")`. Only the lifecycle owner can
republish the held state. Status is read-only.

## Operator assistance and delegation

If a missing decision can be supplied now and the tool is available, call `loopforge_operator_assist`
with `operation="request"`, `question` and `blocker`.
This pauses the held attempt. On `assistance_pending`, inspect
`pendingOperatorRequest.status` in `loopforge_status(view="session")`.

- `awaiting_operator` means ask the recorded question and relay the actual
  answer using `operation="respond"` and `response`. Standalone clients also
  supply the current handle on both calls and `requestId` on the answer.
- `answered_prompt_pending` means the answer was recorded. Have the lifecycle
  owner resume to publish it. Do not answer again.
- If the question is unavailable, ask the lifecycle owner to inspect the
  saved round. Do not invent a replacement.

Follow the updated prompt. The host binds the new work version and clears
the answered request. If the answer reply was lost, inspect the session
before sending anything else. Only a standalone client with the same request
ID and current handle can acknowledge a repeated published answer.
The exchange is recorded as
relayed guidance for this round. It cannot grant permission, change
acceptance or establish a machine observation.

Delegation does not create another LoopForge mode. Give each worker a
self-contained subtask and hard constraints, then place the result in the
evaluation's `worker_results` field. Omit `agentId` unless known. The result is saved with the committed
transaction as an audit report. Record durable findings in Loop Memory.
Worker outcomes cannot edit the global requirements.
