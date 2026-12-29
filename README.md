# LoopForge

**Durable round boundaries for coding agents.**

LoopForge is a local TypeScript runtime and MCP server for coding work that
outlives one model conversation. It gives each work slice a durable boundary,
records what was committed, keeps machine observations beside the record, and
builds the next prompt from committed state.

The coding agent still owns the task: it interprets the objective, plans,
edits files, runs tools, and decides whether to continue or recover. LoopForge
owns the process around that work: typed history, evidence capture, submission
validation, context transitions, and verified restores.

[中文说明](./README.zh-CN.md) · [Package and integration guide](./loopforge/README.md)

## Start with 4.2.0

| How you run the agent | First step |
| --- | --- |
| Claude Code with automatic session changes | Use the [adapter quick start](https://github.com/kyrielrving11/LoopForgeAdapter#quick-start-from-source). The adapter supplies its own LoopForge connection. |
| A client that manages its own MCP tools | [Build and connect the core](#install), then follow the [Forge skill](loopforge/skills/forge/SKILL.md). The client must implement any requested conversation change. |
| An application embedding the runtime | Start with the [TypeScript API](loopforge/README.md#typescript-api) and [trusted input rules](loopforge/README.md#received-inputs-and-current-work-in-420). |

See the [4.2.0 package guide](loopforge/README.md) for the current interface and
[acceptance checks](loopforge/README.md#evidence-and-acceptance).

## The core idea

A long coding task is a sequence of work slices, not one uninterrupted chat.
Conversation history can contain unfinished edits, rejected attempts, stale
claims, or changes that were later abandoned. LoopForge makes the round
boundary explicit:

```text
prepare a prompt from committed state
              |
              v
agent performs one coherent work slice
              |
              v
agent submits an evaluation or requests recovery
              |
              v
LoopForge captures observations and commits or rejects
              |
              v
prepare the next prompt from the new committed state
```

A **round** is one coherent before/after work slice. An **attempt** is a
submission for that round. A rejected attempt can be repaired without becoming
round history; an invalid submission has no lifecycle side effects. A
checkpoint is recovery material, not progress.

## What makes it different

### Committed history is the factual source

Typed round documents and governance events in the Vault are the source of
truth. Prompts, receipts, state files, replay, audit, explain, and metrics are
derived views of that history. They do not maintain a second progress ledger.

This gives a restart a precise starting point: the next prompt is compiled
from what LoopForge committed, not from an informal summary of the previous
conversation.

Read reports with `loopforge_status(view="history")`. Add `loopId` in standalone MCP. Add
`select="timeline"` for compact positions including rollbacks (Replay).
The standalone MCP also offers `view="audit"` and `view="explain"` for diagnostics.
Replay and Explain accept an exact `filter` on `transactionId`,
`checkpointId`, `memoryId`, `commandId`, or `filePath`. All
fields must match the same committed record on the active branch. Replay
filters before paging. Both return `items`. Standalone MCP also includes
`snapshotRef`. For a pinned hosted input read, get it from `view="current", select="focus"`.
Repeat the query with `cursor=nextCursor` while present. Path queries
preserve unknown Git coverage. Replay defaults to compact positions.
Set `detail=true` for full retained reports and rollback details.
Use a nonempty filter with nonblank values. A checkpoint ID can also find
the directive that saved a recovery backup. Replay distinguishes
`backupCheckpointId` from `targetCheckpointId`. Only the target denotes
the selected restore point. For broad matches, page through Replay and
request Explain with a specific `round` to limit the returned detail.

### Agent claims stay separate from machine observations

The agent chooses whether to continue, complete the task or stop with a blocker.
A summary and worker reports are optional. Git and configured commands supply
machine observations. The persisted `EvidencePosture` records facts such as
command status, exit code, requiredness, entrypoint changes, workspace deltas,
and inter-round drift.

Only `complete` can trigger a retry. If a required after-command fails to
pass, the same round gets a new attempt. Prior Dreams survive and the rejected
patch has no effect. A missing collection result is an infrastructure failure.
A `completed` stop records the agent's declaration.

Verification commands should be safe to repeat. An interruption can cause
the same attempt to run again. Use `LOOPFORGE_VERIFICATION_KEY` to isolate
scratch files by attempt, phase and command. Regular evidence collection
runs each configured command once per applicable phase.

By default, `loopforge doctor` runs no verification commands. Explicitly
running `loopforge doctor --repeat-command NAME` runs one enabled command
twice in the current workspace. It skips the second run if the first returned
no exit code. Matching output and an unchanged Git workspace cannot rule out
external side effects.

When the agent is blocked by information, a decision, or an external fact it
cannot resolve from the workspace and committed history, it can ask the operator
when the host offers `loopforge_operator_assist`. The Vault records the
question and the actual answer. The answer guides the same round and attempt.
It confers no permissions and supplies no machine evidence. The agent decides
what, if anything, belongs in Loop Memory. A saved question keeps the loop
paused after disconnection. See the [adapter recovery steps](https://github.com/kyrielrving11/LoopForgeAdapter/blob/main/docs/USER-GUIDE.md#answer-a-saved-question).

### Context boundaries are explicit

Every continuing round declares whether the next model conversation should be
`same_invocation` or `fresh_invocation`. LoopForge derives the corresponding
prompt density: L1 for continuation, L2 for a fresh conversation, and L0 for
an in-context repair retry. The boundary is a committed fact; it is never
inferred from token counts, prompt size, compression events, provider
summaries, or cache state.

A fresh invocation keeps the loop identity and current workspace, but does not
carry the previous transcript, tool output, or uncommitted reasoning. A retry
keeps the logical round and uses a new attempt. Choose a fresh conversation by submitting
`continue` with `next_context="fresh_invocation"`. True loss uses `loopforge_resume` with
`invocationLost`. After compaction the host requests one private read. LoopForge verifies the
active owner and exact held version, then builds a short notice from the
same index as `loopforge_status(view="current")`. The model can continue directly
or read more if needed. See [host handoff and verification](https://github.com/kyrielrving11/LoopForgeAdapter/blob/main/docs/ARCHITECTURE.md#controlled-handoff).

Use `loopforge_status(loopId, view="current", select="focus")` to locate
selected requests and other updates. This can omit continuing obligations.
Use `view="current"` for an index, `select="task"` for acceptance and changes,
and `select="restore"` for the full working snapshot. The initial operator
acceptance remains available via `view="inputs", select="initial"`. Use
`view="inputs", select="directory"` for source identities, scope and render
choices without repeating the originals.
Trusted issuers can [declare exact part scopes and reusable text](loopforge/README.md#received-inputs-and-current-work-in-420).
Focus alone leaves earlier requirements in force. For an exact original use
`view="inputs", select="read"` with `refs`. Check `unresolved` and each entry
in `positions` before acting. Add `partId` with one reference for a named part.
If a focused update has `supplementOf`, pass that value in `refs` to read
the original it supplements.

### Recovery is explicit and verified

Only the agent can request recovery. It selects a checkpoint, and LoopForge
records the rollback directive, restores the workspace and Git state, and
verifies the complete restore boundary before issuing the redo prompt. A failed
restore remains pending and resumable. Recovery does not fabricate an
evaluation, count as progress, or copy claims from the abandoned branch.

### Loop Memory belongs to the loop

Loop Memory is the agent's one durable cognitive channel for the current
branch. Omit `memory_patch` from an evaluation when nothing changed. New
entries start shelved. The prompt shows a lookup route and counts only when relevant. Read `loopforge_status` with `loopId`
and `view="memory"`. Use `search` for short matching excerpts. Pass `memoryIds`
as an array of one or more IDs for current texts in order. The directory may
include `readCurrentExample`. For one ID, add `versionRef` for full details.
Reserve `section="all"` for listings across IDs. Use `display: [{id: "plan", expanded: true}]` for
persistent display or `show_next` for shelved notes in one continuing evaluation.
[Memory controls](loopforge/README.md#memory-controls-in-420) explain exact
citations, version history, input changes and snapshot pages. Author statements
never become instructions or machine evidence.

Between evaluations, `loopforge_dream` can rewrite the held round's Loop Memory
without adding a round, running a command, or changing the workspace. LoopForge
does not read, import, export, or write `CLAUDE.md`, `AGENTS.md`, or provider
memory.

For advanced syntax, `loopforge_status(view="help")` lists the available topics.
Request one with `topic="memory"`, `"opening"`, `"inputs"`, `"history"` or `"compare"`.
These reads return static examples without accessing loop state.

An applied Dream defaults to a short receipt. The host tracks the new handle.
Request `delivery: "full"` to see the entire updated prompt. If the rest of the action surface may have changed,
LoopForge returns the full prompt and explains why. Standalone clients use
`loopforge_status(view="handle")` for a lost handle. For a lost conversation,
use `loopforge_resume` with `invocationLost: true`.

Bookmark an open question with `revisit: [{id: "sample", op: "mark"}]`
in the patch. Use `view="memory", section="revisit"` to find marked entries
and `view="current", select="draft"` for a read-only preview of saved work.
Use `output_summary` for progress, failed attempts and open questions. Only the direct
successor receives a short report or a link. Read it with `view="current", select="handoff"`.
Check `earlierText` for a mark on an older version and `inheritedSources`
for citations carried forward from earlier text. Only an explicit clear
or removal retires the mark. A report stays in history.

Add a note with `{"upsert":[{"text":"…"}]}` in `memory_patch`. LoopForge
returns a new ID for each unnamed entry. Reuse its exact ID to edit, or name a
new entry to select it in the same patch.
Detailed Replay and Explain list memory operations by ID. To read an actual revision,
use `loopforge_status(loopId, view="memory", memoryIds=["plan"], section="revisions")`.
An [independent opening](loopforge/README.md#independent-openings-and-delivery)
can select entries, named input parts, initial excerpts or observations. Inspect the reasons in standalone MCP with
`view="explain", section="delivery", deliveryRef`.
Check the current workspace before relying on an old conclusion.

On a verified continuation or retry, an unchanged optional reference can
appear as a short address. Use `view="inputs", select="read"` with its
`refs` and `partId` for the original. [Delivery evidence](loopforge/README.md#verified-continuations)
expires when the live work changes. Recovery still uses the complete current work.

### The handle protects the held round

In controlled sessions the host binds status to the current loop, pins writes to
the version held at admission and answers to the pending question. Use
`loopforge_checkpoint({})` to save the workspace. Stale requests cannot write.
Standalone clients pass `loopId` for loop-specific reads. `all` and `help` need
no ID. Use the latest `submissionHandle` for next, dream, checkpoint and
operator assistance. Supply `requestId` on an answer and `sessionId` for pause or stop.

## Keeping the original task and recovering work

The first work prompt delivers the original task. Later prompts retain
hard constraints, current changes and a task lookup. Earlier whole requests
outside the current focus and updates remain active behind a directory link.
Read the task declaration and applicable inputs before claiming completion.
Command observations stay available by explicit read. Retries show rejection
findings and the work needed to resolve them.

The operator task, success criteria, bindings and hard constraints remain
stable. Use Loop Memory to revise a working hypothesis. The agent can work
within the current round, save a Dream or submit progress at a useful boundary.
There is no round cap.

Use policy version `"18"` for a new loop. Invalid policy values and excess
distinct criteria (default limit 12) fail before the loop starts. Earlier
transaction schemas are legacy and are never migrated. Version 4.2.0 uses
Loop Store schema 3. Schema-1 and schema-2 directories report `legacy_store` and stay
untouched. Use a new loop ID for new work.

In 4.2.0 the MCP status views `current`, `inputs`, `memory` and `history`
separate held work, exact originals, author notes and committed reports.
[Source identity and intake](loopforge/README.md#received-inputs-and-current-work-in-420)
explains how a trusted application supplies scoped revisions.

Checkpoints bind the current Git branch and staged changes. Agent-requested
recovery saves a local pre-restore backup before committing the directive.
Use the directive transaction ID from Explain to retrieve it outside the repository.

```bash
loopforge recovery export --loop LOOP_ID --transaction TRANSACTION_ID --output ../recovered
```

## A typical loop

1. With a supervisor, use its held prompt. For direct MCP, check
   `loopforge_status(view="all")`, then resume the existing loop or start a
   new objective.
2. Execute the returned prompt and make one coherent change in the workspace.
3. Inspect the actual workspace and configured command observations.
4. Submit one evaluation, or submit one explicit
   recovery request. Every evaluation needs `decision`. Include `memory_patch` only for changes.
   Choose `continue` with `next_context`, `complete`, or `blocked` with
   a concrete `blocker`. Only `continue` can request `show_next`.
5. Check the receipt before continuing. A rejection stays in this round.
   If the reply is lost, check `view="session"` and `view="history"`. The
   latest committed `last_submission` may predate this attempt. Resume a
   stalled successor without resubmitting the same work.

Follow the current MCP schema. Standalone clients can check `guidanceId`
in result metadata. In a hosted conversation the supervisor manages this
metadata. Each explicit `currentUserInstruction` is a separate relay, so
omit it on a plain resume.

## Install

Use Node.js 18 or later. To run this checkout, start in a directory for tools
and replace the example project path with an existing workspace. These
PowerShell commands keep the core entrypoint absolute when changing directories.

```powershell
git clone https://github.com/kyrielrving11/LoopForge.git
Set-Location LoopForge/loopforge
npm ci
npm run build
$Core = (Resolve-Path ./dist/cli.js).Path
node $Core --version
Set-Location 'C:\work\my-project'
$Project = (Get-Location).Path
node $Core init --client claude --workspace $Project
node $Core doctor --json
```

For **direct Claude MCP** only, register this build once in the project.

```powershell
claude mcp add loopforge -- node "$Core" mcp --workspace "$Project"
```

Use `--client codex` and the corresponding `codex mcp add` command for Codex.
For a supervised run, skip manual registration. The adapter starts the core
with `--loopforge-cli "$Core"`. The [integration guide](loopforge/README.md)
covers installation paths, existing policies, CLI commands and recovery.

## What LoopForge does not do

- It does not interpret the coding task or replace the agent's planning.
- It does not treat a claim, summary, or Loop Memory entry as machine evidence.
- It does not infer progress from conversation text or host memory.
- It does not choose a recovery target or restore the workspace on its own.
- It does not guarantee that a completed loop produced a correct result.

## License

MIT
