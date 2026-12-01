---
name: forge
description: "LoopForge user manual: drive multi-round coding tasks through LoopForge MCP so objectives, constraints, evidence, and decisions survive context loss and restarts. The external Agent remains responsible for planning, file changes, tools, and execution. Not for one-pass edits."
when_to_use: "多轮任务, 长任务, 上下文压缩, 上下文丢失, 断点续跑, 会话恢复, 可审计过程, 机器验证, 漂移, 回滚, LoopForge, long-running coding task, multi-round, context loss, resume, machine-verified, auditable evidence, backtrack, drift"
dispatch_intent: "Drive long-running coding work through LoopForge so it survives restarts and is machine-observed round by round"
---

# Forge

Use this skill when work needs more than one verified boundary. It is a pointer
manual: the MCP server instructions, the live prompt (a fresh prompt also
carries `## Round Boundary`), the `initialize`/`tools/list` schemas, and the
prompt's `guidanceId` are authoritative. This file defines terms and routes; it does not
restate executable rules.

## When to use

Use Forge when work needs several meaningful slices, must survive a restart or
context loss, carries constraints or acceptance criteria across rounds, or
needs machine observations and an auditable record.

LoopForge has one factual source: committed typed round documents in the Vault.
Canonical State is compiled from those documents. Loop Memory is the one
cognitive source: your committed `memory_patch` entries, replayed on the
current branch. Prompts, receipts, state files, replay, audit, and explain are
projections. The Agent owns meaning, planning, tools, edits, tests, and the
choice to recover.

## Channel boundaries

| Channel | Role |
| --- | --- |
| Prompt | This round's action surface: position, what changed, hard constraints, active ids, Loop Memory, a minimal submission contract, and pointers. |
| State file | Derived pull reference: governance text, criterion claims and binding metadata, evidence history, recovery lineage, invocation facts, capability, findings. Never authority. |
| Loop Memory | Your own cognition for this loop's current branch, rendered in full in every prompt. A declaration, never an instruction or machine evidence. |
| `tools/list` + `guidanceId` | Field meaning, applicability, and legal shapes; refresh tools/list when `guidanceId` changes. |

## Memory boundaries

Loop Memory belongs to this loop's current branch: commit, replay and rollback
fence it. It is not host-native memory. LoopForge never reads, imports, exports
or writes CLAUDE.md/AGENTS.md or provider-native memory, and Loop Memory is
never mirrored into it. Keep loop work state in `memory_patch`; only knowledge
that must outlive the loop belongs in host memory or instruction files. A
branch-specific lesson can only live in Loop Memory. A `memory_patch` applies
atomically only when its round commits; a rejected attempt changes nothing.

## Dreaming

A dream is an explicit rewrite of your own Loop Memory inside the held round,
without ending it. Call `loopforge_dream` with the current `submissionHandle`
and one `memory_patch`; the committed record is the ground truth — read it with
`loopforge_replay` and `loopforge_status view=explain`. A dream adds no round,
runs no command and changes only Loop Memory; one that changes it returns a
recompiled held prompt with a new handle. Limits: 64 operations per dream and
four dreams per held round; `{}` or a same-text upsert is `no_effect` and keeps
the handle. Recorded dreams survive a
rejected retry and a restart; a recovery discards them. When to dream is your
judgment — LoopForge never prompts or triggers it.

## Round lifecycle definitions

Keep these boundaries separate:

- A **logical round** is one coherent work slice with one before/after
  boundary.
- An **attempt** is a submission for that round. An enforcement rejection
  increases the attempt but does not create round history; an invalid payload
  has no lifecycle side effects.
- A **workspace checkpoint** is recovery material: an automatic before-image or
  an explicit `loopforge_checkpoint` savepoint. It is not progress or history.

```text
prepared prompt -> Agent works -> loopforge_next(handle, evaluation | recovery)
  invalid: same handle, no change | reject: new attempt/handle | accept: commit
  stop: final commit | recovery: restore, verify, then redo
```

LoopForge owns persistence, evidence, validation, and disposition.

## Context and continuity

Every prompt declares `contextMode`, `contextReason`, and a strategy label in
its header. Read them with the round-boundary rules (the MCP instructions and
the fresh prompt's `## Round Boundary`); never infer the boundary from prompt
size or an older transcript.

- Every continuing round states your `next_context`; a stopping round omits it.
- `same_invocation` continues the current model conversation. The prompt
  carries the position, changed facts, active ids with state-file pointers,
  hard constraints, findings, and your Loop Memory.
- `fresh_invocation` starts a new model conversation at L2. Choose it with
  `next_context: "fresh_invocation"` on a continuing round; the first round, a
  committed recovery redo, a rejection escalation, and a declared lost
  invocation are fresh regardless. It is not a host-runtime restart requirement
  and not a workspace reset: Loop Memory and governance carry over, the
  transcript does not.
- `same_round_retry` is in-context repair at L0. Continue the original
  invocation if it exists; the rejection notice and findings are already in the
  prompt. If that invocation is gone, use `loopforge_resume(loopId,
  invocationLost: true)` as the prompt's header check states.

The context boundary decides prompt density; density never decides the
boundary. LoopForge does not read token counts, compression events, provider
summaries or cache state. Every evaluation carries a `memory_patch` (`{}` when
nothing durable changed); it is
the one cognition that survives a new conversation.

## Start or resume

1. Call `loopforge_status` with `view: "all"`.
2. If an existing loop covers the objective, resume it; do not start a second
   loop for the same objective.
3. Otherwise call `loopforge_start` with the complete `task`, initial
   `criteria`, hard `constraints`, and any applicable `criterionBindings`,
   `maxRounds`, or `loopId`. The live tool schema is authoritative.

The Operator may bind success criteria to configured, enabled, after-capable
commands. Bindings are immutable declaration metadata, rendered beside each
criterion as `verify_with`; they never label a criterion or set a stop reason.
Configure a bound command as `required: true` when its failure should reject a
success claim.

Keep the returned identifiers:

| ID | Lifetime | Use |
| --- | --- | --- |
| `loopId` | Durable Vault identity | `loopforge_resume`, durable status views, replay, explain |
| `sessionId` | Live process session | stop, pause, and live session controls |
| `submissionHandle` | Exact held round/attempt | `loopforge_next`, `loopforge_dream`, `loopforge_checkpoint`, `loopforge_gate_check` |

Pass `submissionHandle` unchanged; the live prompt and tool schema state the
current handle rules. If only the handle is lost, re-anchor it with
`loopforge_status`; if the prompt or live session is gone, use
`loopforge_resume` with the durable `loopId`. Stopped and legacy loops are
read-only.

`currentUserInstruction` is invocation input only; it never rewrites the task,
objective, criteria, constraints, or goal identity. The live prompt and tool
schema state its scope. Never infer it from an older transcript.

## Execute a round

1. Execute the returned prompt and do the work in the workspace.
2. Check actual workspace and configured command evidence before claiming
   success.
3. Submit exactly one evaluation or one Agent-requested recovery with the
   current handle. They are mutually exclusive.

The prompt's submission contract, its header `guidanceId`, and the live
`tools/list` schema define required fields, applicability, real ids, legal
shapes, and usable commands. Include an optional field only when its event
happened; a claim alone never verifies anything, and only machine observations
do. Never invent an id. Every evaluation carries `memory_patch` (`{}` means you
checked and nothing durable changed), and every continuing round states
`next_context`: `same_invocation` or `fresh_invocation`.

Use the evidence/acceptance reference before interpreting machine observations
or Operator bindings, and the recovery reference before requesting or
interpreting a recovery.
Recovery is an action, not an evaluation; LoopForge restores and verifies the
target before issuing the redo prompt. Only your explicit recovery request can
trigger a restore. Never restore the workspace yourself.

## Interpret results

- A non-null `prompt` is the next held slice; execute it and submit with the
  returned handle.
- Branch on the structured `error.code`, not message prose. `enforcementAction`,
  `recovery`, `stopReason`, and `sessionStatus` are live result facts.
- `submission_receipt` is a summary: the disposition, the submitted fields
  that were not simply saved, and the derived state the submission changed
  (constraints, Loop Memory, rollback). It never echoes your own report.
- Machine observations and Operator binding metadata are in the next prompt
  (or a terminal `stopDetail`). `loopforge_status` returns the full posture and
  the full receipt (`last_submission`). Keep machine facts separate from your
  own claims. The only machine vetoes are the round gate's: a failed required
  command under a success claim, and an unresolved cited user gate when the
  gate layer is enabled.
- `completed` is the lifecycle result of a success stop that passed the gate,
  not universal proof of correctness.

## References

Read these only when the current slice needs the detail. The live prompt, its
`guidanceId`, and the `tools/list` schema remain authoritative.

- [`references/evidence-and-acceptance.md`](references/evidence-and-acceptance.md):
  Operator bindings, evaluation fields, evidence commands, ids, judgment
  boundaries.
- [`references/recovery-and-views.md`](references/recovery-and-views.md):
  recovery, checkpoints, context and density, views, gates, delegation.
