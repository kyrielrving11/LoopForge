---
name: forge
description: "Use LoopForge MCP to run or resume multi-round coding tasks, preserve requirements and working memory across context changes, inspect evidence, or recover a checkpoint. 适用于 LoopForge 长程编码、跨轮交接、上下文恢复与取证。"
---

# Forge

Use the MCP server instructions from `initialize`, the current work prompt and
the live `tools/list` schemas. Standalone clients refresh on a `guidanceId` change.
You choose the work, run the tools and judge the result. LoopForge records
submissions and observations in the workspace Vault.

## Enter the right loop

- **A supervisor supplied the prompt.** Work from it. The supervisor owns
  startup, pause, resume and stop. Use only the tools exposed to this session.
- **You manage the lifecycle.** Check `loopforge_status(view="all")` in the
  target workspace. Use `loopforge_resume` with the durable `loopId` for an
  existing resumable objective. Use `loopforge_start` for a new objective.

In `loopforge_status`, omit `view` with `select`, `section`, `topic`, `memoryIds`
or `search`. Use `{"select":"active"}` for active input parts and `{"memoryIds":["plan"]}`
for a note. Use `loopforge_status(view="help")` to list topics or pass
`{"topic":"opening"}` for one example. Topics include `memory`, `opening`,
`inputs`, `history` and `compare`.
For earlier rounds use `loopforge_status(view="history")`. Add
`select="timeline"` to include rollbacks.

With a controlled host, use the current loop directly. The host binds status,
writes and answers to the active work. Use `loopforge_status({})` for orientation
and `loopforge_checkpoint({})` to save the workspace.
In standalone mode, add `loopId` to loop-specific reads. `all` and `help`
need no ID. Copy the latest `submissionHandle` into next, dream, checkpoint
and operator assistance. Add `requestId` to an answer. Use `sessionId` for
pause and stop. If you lose the handle, read `loopforge_status(loopId, view="handle")`
and check for changed instructions before writing.

## Round Boundary

Stay in the round while its work continues. Choose a boundary when there is a
coherent result to assess. A test run, a message or a compact event alone
does not require a submission. Check the workspace and observations.

Use `loopforge_next` with one decision. Put all round fields inside
`evaluation`, including `next_context` and `memory_patch` when used.
Omit `memory_patch` when nothing changed.
Keep `recovery` and `currentUserInstruction` outside `evaluation`.
To consider a new instruction before stopping, send `currentUserInstruction`
alone to `loopforge_next`, review the updated work, then decide.

| Decision | When to use it | Additional field |
| --- | --- | --- |
| `continue` | More work remains | `next_context` set to `same_invocation` or `fresh_invocation` |
| `complete` | You judge the entire task complete | Omit `next_context` and `blocker` |
| `blocked` | You intend to end the loop with an unresolved obstacle | `blocker` describing the obstacle |

If the host offers `loopforge_operator_assist` and an answer can unblock the
round, request assistance and relay the actual answer. On `assistance_pending`,
read `pendingOperatorRequest` in `loopforge_status(view="session")`. Resolve
the [pending question](references/recovery-and-views.md#operator-assistance-and-delegation)
before any other write. Leave hosted recovery to the supervisor.
Without an answer channel, continue independent work or submit `blocked`
when no progress is possible.
Use `loopforge_checkpoint` to save a mid-round restore point. For rollback, read the
[recovery procedure](references/recovery-and-views.md#agent-recovery)
before requesting `recovery` in place of an evaluation.

Read `submission_receipt` when returned. A successful hosted handoff to a
fresh conversation or a stop ends the old conversation without a tool reply.
On rejection, retry this round using the updated prompt. Earlier Dreams
survive. The rejected evaluation and patch do not. If the outcome is unknown,
check `view="session"` and `view="history"` before retrying.
`last_submission` can still refer to an earlier commit.
Check an external action at its destination before repeating it.

## What will help later?

- **Save during work** with `loopforge_dream` if a method or finding could be
  lost before handoff. Include how to check it when useful. For example,
  `{"memory_patch":{"upsert":[{"text":"To isolate the flaky test, replay the failing seed twice with one worker."}]}}`
  adds a shelved note.
  Check `dream.applied` and use the returned ID to edit. Give a new note
  an ID when referring to it in the same patch. An optional `title` helps you
  recognize the note in the directory. Use `view="memory"` with `memoryIds`
  for text or `search` for case-sensitive excerpts.
- **At handoff**, use `evaluation.output_summary` for results or failed attempts
  the next round would otherwise repeat. Use `evaluation.memory_patch` for
  changes worth keeping across rounds. Skip edits already saved by Dream.
  Check saved edits with `select="draft"`. Read the direct handoff with
  `select="handoff"` on the successor's first attempt, or use `view="history"` for older reports.
- **Show a shelved note next round** with `show_next`, even when starting fresh.
  For example, if the saved ID is `plan`, a hosted `loopforge_next` call can use
  `{"evaluation":{"decision":"continue","next_context":"fresh_invocation","memory_patch":{"show_next":["plan"]}}}`.
  Use `display` for repeated display. Choose `opening` when display depends on
  a fresh start or you need original inputs or observations. See [memory selection](references/recovery-and-views.md#memory-selection).
- **Keep a doubt for review** with `revisit: [{id: "sample", op: "mark"}]`.
  It marks this version without expanding the note. Read marks with
  `{"section":"revisit"}`. If `earlierText` is true, compare the marked text
  (`memoryIds=[id]`, `versionRef=mark.markedAt`) with the current text
  (`memoryIds=[id]`). Mark again to move the bookmark or use `op: "clear"` to withdraw it.
- **To check the task**, read `view="current", select="task"` for the initial
  acceptance and the current index of trusted changes. Use `view="inputs"`
  for exact originals. The optional state file contains a derived task declaration.
- **After compression**, continue the same work. If something is missing,
  use `loopforge_status(view="current")` for an index or read the relevant source
  directly. Use `select="details"` for the full read-only snapshot.
  Trace requirements back to `view="inputs"`. A `currentUserInstruction`
  relay cannot grant permission or change acceptance. Send it only for a new
  instruction. Repeating the same text creates another input.
- **When continuing**, choose `same_invocation` while the discussion helps.
  Choose `fresh_invocation` when old discussion distracts. It starts a new
  model conversation with no host-runtime restart requirement. The workspace,
  handoff and Loop Memory survive. Report an unexpectedly lost conversation
  to the lifecycle owner.

Operator criterion bindings are immutable declaration metadata. Keep
author reports separate from machine observations. See
[evidence and acceptance](references/evidence-and-acceptance.md) for required
checks and [status views](references/recovery-and-views.md#read-only-views)
for exact reads, receipts and pagination.
