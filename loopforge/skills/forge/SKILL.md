---
name: forge
description: "LoopForge user manual: drive multi-round coding tasks through LoopForge MCP so objectives, constraints, evidence, and decisions survive context loss and restarts. The external Agent remains responsible for planning, file changes, tools, and execution. Not for one-pass edits."
when_to_use: "多轮任务, 长任务, 上下文压缩, 上下文丢失, 断点续跑, 会话恢复, 可审计过程, 机器验证, 漂移, 回滚, LoopForge, long-running coding task, multi-round, context loss, resume, machine-verified, auditable evidence, backtrack, drift"
dispatch_intent: "Drive long-running coding work through LoopForge so it survives restarts and is machine-observed round by round"
---

# Forge

Use Forge for work that needs multiple verified slices, durable constraints or
acceptance criteria, context recovery, or an auditable record. The live MCP
server instructions from `initialize`, the prompt, `tools/list` schemas, and
`guidanceId` are authoritative; this skill is a workflow guide, not a second
rule set.

LoopForge's factual source is committed typed rounds in the Vault. Its only
cognitive source is the Agent's committed `memory_patch`, replayed on the
current branch. The Agent owns planning, meaning, edits, tools, tests, and any
recovery decision.

## Start or Resume

When a supervisor has already supplied a held prompt, work from that prompt.
The supervisor manages startup and resume. The steps below apply only when
you own the lifecycle and the corresponding tools are available.

1. Call `loopforge_status` with `view: "all"`.
2. Resume an existing loop for the objective; do not start a duplicate.
3. Otherwise call `loopforge_start` with the task, initial criteria, hard
   constraints, and applicable `criterionBindings` or `loopId`.

Keep the returned identifiers:

| ID | Use |
| --- | --- |
| `loopId` | Durable identity for resume and loop views. |
| `sessionId` | Live session controls such as pause or stop. |
| `submissionHandle` | Exact held round/attempt for next, dream, checkpoint, or operator-assist calls. |

Pass the handle unchanged. Fetch a missing handle with `loopforge_status`
`view="handle"`. After compression read `view="current"`. If the live session
is gone, ask the lifecycle owner to resume. A stopped or legacy loop is read-only.
`currentUserInstruction` is an unverified relay and cannot grant permission
or change the task, criteria, constraints or loop identity.

## Round Boundary

A round is one reviewable work slice that produces a coherent, checkable result.
The MCP server instructions define when to submit and how continuation works.
A retry is another attempt, not a new round; a checkpoint is recovery material,
not progress.

## Work and Submit

Execute the returned prompt in the workspace. Check the actual workspace and
configured command observations before reporting success. Submit one
evaluation or one Agent-requested recovery through `loopforge_next`; they are
mutually exclusive. Always include `submissionHandle`. With only that handle
and `currentUserInstruction`, the held prompt recompiles without advancing.

Every evaluation includes `memory_patch` (`{}` means checked, no durable change).
Continuing rounds include `next_context` (`same_invocation` or
`fresh_invocation`); stopping rounds omit it. Include optional fields only when
their event occurred. The prompt contract, its `guidanceId`, and the live tool
schema define field meaning and legal shapes. Use supplied IDs for existing
references. You name new Loop Memory entries. Agent claims are not evidence.

A recovery is an explicit action, not an evaluation: LoopForge restores and
verifies its target before issuing the redo prompt. Never restore the workspace
yourself. Read the recovery reference before requesting one.

## Continuity and Memory

Use each prompt's `contextMode`, `contextReason`, and strategy label; do not
infer a boundary from prompt size, token counts, or an old transcript. A fresh
invocation starts a new model conversation while the loop and modified
workspace continue; it is not a host-runtime restart requirement. Every
continuing round states `next_context`; the first round, recovery redo,
and declared lost invocation are fresh regardless. Rejection count never
forces a switch. When offered, `loopforge_restart_held` opens a clean
conversation at this round and attempt without submitting. If
an in-context invocation is gone, the lifecycle owner calls
`loopforge_resume(loopId, invocationLost: true)` for the same round and attempt.
The host/provider may compress a continuing transcript; LoopForge cannot
observe which details remain. A compressed transcript is still the same
invocation. Read `loopforge_status(loopId, view="current")` to recover the
work and `view="handle"` for the current handle.

`next_context` chooses transcript continuity; `memory_patch` chooses which
selective Agent cognition enters later rounds. Loop Memory is branch-scoped,
durable cognition for every later round, whether the next invocation continues
this conversation or starts clean. Before choosing `fresh_invocation`, write
any useful judgment that the workspace and committed facts cannot recover into
`memory_patch`. It is not a transcript, instruction, evidence, or governance
source.
LoopForge never reads, imports, exports, or writes host-native memory
(`CLAUDE.md`, `AGENTS.md`, or provider memory). `loopforge_dream` rewrites the
same memory inside the held round; it adds no round or command. `{}` or a
patch with no effective changes keeps the handle and returns `no_effect`.
New entries start shelved. Use `loopforge_status(loopId, view="memory")`
for the directory, then add `memoryId` for an exact read. Use `expand`
for persistent display or `show_next` in a continuing evaluation for one round.
Use `memory_patch.opening` for an ordered selection at an independent opening.
Dream can target this held round. A continuing evaluation can target its
successor. Read `view="current"` after compression, and check display
choices with `view="explain", section="delivery"`. Applied dreams survive
compression, retry and restart but recovery discards them.
`delivery: "effect"` asks for the new handle, the
applied change and the current stateHash instead of the recompiled prompt;
LoopForge falls back to the full prompt when the recompile changes anything
outside Loop Memory. Dream limits and patch shape are in the live schema.

Operator criterion bindings are immutable declaration metadata rendered beside
criteria. They do not label criteria or set a stop reason; strictness comes
from a bound command's own `required: true` setting. Read the evidence
reference for the acceptance boundary.

## Read Results

- A non-null `prompt` is the next held slice; use its returned handle.
- Branch on structured `error.code`, not message prose.
- `submission_receipt` reports disposition, submitted reports not simply
  saved, and derived-state changes; it does not echo the Agent's report.
- Machine observations are facts about executions, not a verdict on the work.
  `completed` records a completion request accepted by the round gate.

Read [`references/evidence-and-acceptance.md`](references/evidence-and-acceptance.md)
for Operator bindings, evidence, and claim boundaries. Read
[`references/recovery-and-views.md`](references/recovery-and-views.md) for
recovery, checkpoints, context density, status views, operator assistance, and
delegation.
Refresh `tools/list` when the prompt or response reports a different
`guidanceId`.
