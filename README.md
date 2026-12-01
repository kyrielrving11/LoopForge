# LoopForge

**Durable work continuity and machine evidence for multi-round coding agents.**

Coding agents can make progress quickly. The hard part is keeping that progress
reliable across rounds: a conversation may be summarized, interrupted, or
restarted, while accepted work, failed attempts, machine observations, and
abandoned changes all risk blending together.

LoopForge gives each work round a durable boundary. It records what was
committed, keeps machine observations attached to that record, and prepares the
prompt for the next model invocation from the resulting state. The agent still
decides what the task means and how to do it; LoopForge makes the process around
that work traceable and recoverable.

[中文说明](./README.zh-CN.md) · [Package and integration guide](./loopforge/README.md)

## The problem

A long coding task is not one uninterrupted action. It is a sequence of work
slices, decisions, checks, and sometimes course corrections. Conversation
history is useful, but it is not a dependable record of that sequence. It can
include unsubmitted work, rejected attempts, claims that checks did not confirm,
and changes that were later abandoned.

LoopForge treats each accepted round as a transaction in a typed history. The
next round is prepared from committed state, not inferred from an informal
summary. When something is uncertain, that uncertainty remains visible instead
of being converted into a pass or an empty result.

## How a round works

```text
LoopForge prepares a prompt from committed state
                       |
                       v
Agent interprets the task and performs a work slice
                       |
                       v
Agent submits a structured result or requests recovery
                       |
                       v
LoopForge observes, validates, and commits or rejects
                       |
                       v
The next prompt is derived from the resulting state
```

A round is a coherent work slice with a before/after evidence boundary. The
agent decides whether that slice is complete and whether to continue. A
rejected attempt does not become committed round history. An invalid submission
does not advance the round. Accepted outcomes and their observations are
recorded together.

For example, when an agent builds a feature over several slices, each accepted
slice leaves a typed record and observations from the same boundary. The next
round's prompt is derived from committed state, and any new model conversation
starts from that projection rather than the old transcript. If the agent
decides to abandon its approach, it can request a restore; LoopForge verifies
the target workspace before work resumes.

## What makes LoopForge different

### Durable rounds, not conversation summaries

LoopForge stores committed rounds as typed records in the Vault. That history
is the factual source for prompts and read-only views. A state file, receipt,
replay, audit, or explanation is a projection of that history, never a parallel
ledger. This keeps accepted work distinct from attempts that were rejected or
later abandoned.

### Agent reports and machine evidence stay separate

The agent reports what it believes it changed or completed. LoopForge records
those reports as claims. Git workspace observations and explicitly configured
verification commands provide machine-visible evidence. A claim alone does not
verify a result, and an unavailable observation remains unknown. The persisted
evidence posture is derived once at commit and reused by prompts, receipts, and
read-only views.

The persisted evidence posture is a pure observation: command status, exit
code, `required`, the three-state `entrypointChanged` fact, the Git workspace
delta, and inter-round drift. It carries no verdict, success boolean,
acceptance label, or findings. The only machine vetoes are the round gate's two
rules — a success claim contradicted by a failed required after-phase command,
and an opt-in cited user gate with no approval. A loop reported as `completed`
is the agent's success stop that passed that gate; it is not a universal proof
that the task is correct.

Loop start can bind success criteria to configured after-capable command ids.
Bindings are immutable declaration metadata rendered beside the criterion as
`verify_with`; LoopForge does not label criteria from them, evaluate them per
round, or derive a stop reason from them. Strictness comes only from a command's
own `required: true` flag.

### Context is an explicit, boundary-owned decision

Every continuing round states the agent's `next_context`:
`"same_invocation"` continues the current model conversation, while
`"fresh_invocation"` starts the next round clean. A stopping round omits it. The
first round, a committed recovery redo, a repeated same-check rejection
escalation, and a host-declared lost invocation are fresh regardless. The
context boundary decides prompt density (L2 / L1 / L0), never the reverse;
LoopForge does not read token counts, compression events, provider summaries, or
cache state.

`fresh_invocation` starts a new model conversation at L2; the previous
transcript, tool outputs, and uncommitted reasoning do not carry into it. It is
not a host restart or workspace reset: the same loop identity and current
modified workspace continue, and a live host may keep its MCP connection, tools,
and installed skill files warm.

Each fact has one home. The prompt is the round's action surface: position,
what changed, hard-constraint red lines, active ids, the agent's Loop Memory, a
submission contract (spelled out once per conversation, then one line), and
pointers to the derived state file. In a
continuing conversation, unchanged governance text moves behind
`→ <statePath>#governance`; with the state file disabled, the prompt falls back
to inline text. Field meaning lives in the `tools/list` schema, identified by a
`guidanceId` carried in the prompt header, artifact, and responses. Agent
reports remain labelled as reports; they do not become machine facts.

### Recovery with a verified restore boundary

When the agent decides its current direction should be abandoned, it can request
recovery to an available workspace checkpoint. LoopForge records the rollback
directive, restores the files and Git state, and verifies the complete restore
boundary before issuing the redo prompt. LoopForge never selects a target or
restores the workspace on its own: only an explicit Agent recovery request
executes a restore.

Recovery does not fabricate a successful evaluation or treat a restore as
progress. The directive records the reason, target, machine-observed skipped
files, abandoned rounds, and the required upsert-only Loop Memory patch (`{}`
means no new recovery cognition); it copies no Agent assumptions or reported
discoveries from the abandoned branch. The redo continues from the verified
workspace and the current branch's Loop Memory.

### Loop Memory, not host memory

Loop Memory is the agent's own cognition for one loop's current branch. Every
evaluation commits a required `memory_patch` (`{}` is a legal no-op: "checked;
nothing durable changed"), re-rendered in full in every prompt, and fenced by
commit and rollback like the rest of the branch. Each entry names the round that
last changed it (`(rN)`). It is a declaration, never an instruction or machine
evidence.

Between evaluations, the agent can call `loopforge_dream` with the held
`submissionHandle` to rewrite Loop Memory against the committed record
(`loopforge_replay` / `loopforge_status view=explain`) without ending the round.
A dream adds no round, runs no command, and changes no workspace: up to 64
operations per dream and four dreams per round. A dream that changes memory
recompiles the held prompt and returns a new handle; `{}` or a same-text upsert
is `no_effect` and keeps the handle. Held dreams survive retries and restarts,
commit with the round, and are discarded when a recovery abandons the round. The committed record is the
ground truth; machine observations are facts, earlier reports are claims.
LoopForge never reads, imports, exports or writes host-native memory such as
`CLAUDE.md`, `AGENTS.md`, or provider memory, and loop continuity never depends
on it.

## Responsibility boundary

The agent owns task interpretation, planning, tool use, implementation, and the
decision to request recovery. LoopForge owns committed round history, configured
observations, deterministic boundary checks, and verified restore mechanics.

LoopForge is not a coding agent, planner, or guarantee that a task is correct.
It does not manage host-native memory or provider caches; Loop Memory belongs
to the loop and is never mirrored into them. It gives an external agent a
durable process around its work, while leaving the reasoning and decisions with
that agent.

## Install

```bash
npm install -g loopforge
loopforge init --client claude
claude mcp add loopforge -- npx loopforge mcp
```

LoopForge requires Node.js 18 or newer and has zero runtime dependencies. For
supported clients, CLI options, MCP tools, and the TypeScript API, see the
[package and integration guide](./loopforge/README.md). The package version is
defined by [`loopforge/package.json`](./loopforge/package.json).

## License

MIT
