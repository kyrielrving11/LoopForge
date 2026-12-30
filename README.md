# LoopForge

**Durable round boundaries for coding agents.**

LoopForge is a local TypeScript runtime and MCP server for coding work that
outlives one model conversation. It gives each slice of work a durable
boundary, records what was committed, keeps machine observations beside the
Agent's claims, and compiles the next prompt from committed state.

The coding Agent still owns the task: it interprets the goal, plans, edits
files, runs tools, and decides whether to continue, finish or recover.
LoopForge owns the process around that work: typed history, observation
capture, submission validation, context transitions and verified restores.

[中文说明](./README.zh-CN.md) · [Package and integration guide](./loopforge/README.md)

## Start with 4.2.0

| How you run the agent | First step |
| --- | --- |
| Claude Code with the adapter | [Adapter quick start](https://github.com/kyrielrving11/LoopForgeAdapter#quick-start-from-source). The adapter manages the connection and conversation changes. |
| A client with its own MCP tools | [Build and connect](#install-and-connect), then follow the [Forge skill](./loopforge/skills/forge/SKILL.md). The client carries out requested conversation changes. |
| An application embedding the runtime | [TypeScript API](./loopforge/README.md#typescript-api) and [trusted input rules](./loopforge/README.md#received-inputs-and-current-work-in-420). |

The [package guide](./loopforge/README.md) documents the full 4.2.0 interface.

## How it works

A long coding task is a series of work slices. The Agent starts from the
current prompt, works in the repository and chooses how to proceed.

```text
Held round
├─ evaluation → collect observations
│  ├─ accepted → commit the round, then continue or stop
│  └─ rejected → repair the same round in the same conversation
├─ recovery → record the directive → restore and verify → redo in fresh context
└─ operator question → wait for an answer → refresh the same attempt
```

A **round** is one coherent work slice. An **attempt** is one submission for
that round. A rejected attempt can be repaired within the same round and
never becomes round history. A **checkpoint** is recovery material, not
progress.

## Key points

- Committed history is the only source of facts. Typed round documents and
  governance events in the local Vault are the source of truth. Prompts,
  receipts, state files, Replay and other views are derived from them; there
  is no second progress ledger.
- Agent claims and machine observations stay separate. The Agent chooses to
  continue, complete or stop blocked; Git and configured commands supply the
  observations saved as `EvidencePosture`. Only `complete` is retried when a
  required after-command fails. `loopforge doctor` runs no commands unless
  `--repeat-command NAME` asks it to check that a command is repeatable.
- Context boundaries are explicit. Each continuing round declares
  `same_invocation` or `fresh_invocation`, which sets prompt density (L1 or
  L2; an in-context retry uses L0). The boundary is never inferred from token
  counts, compaction events or cache state. A lost invocation is recovered
  with `loopforge_resume` and `invocationLost: true`.
- Recovery is explicit and verified. Only the Agent requests recovery and
  chooses the checkpoint. LoopForge records the rollback directive, restores
  the workspace and Git state, verifies the restore, and only then issues the
  redo prompt. A failed restore stays pending and can be resumed.
- Loop Memory belongs to the loop. It is the Agent's one durable channel for
  the current branch, updated through `memory_patch` and never used as
  evidence or a completion gate. `loopforge_dream` rewrites it for the held
  round without adding a round or changing the workspace. LoopForge never
  reads or writes `CLAUDE.md`, `AGENTS.md` or provider memory.
- The submission handle protects the held round. A controlled host binds each
  call to the current loop, work version and pending question. A standalone
  client passes the latest `submissionHandle`, plus `loopId`, `requestId` or
  `sessionId` where a tool asks for them. A stale request cannot write.
- If `loopforge_operator_assist` is available, the Agent can pause for an
  answer. On `assistance_pending`, read `loopforge_status(view="session")`
  and resolve the pending question before writing again. The Vault records
  the exchange as guidance for this round. It grants no permission and
  supplies no machine evidence.

The operator's task, success criteria, criterion bindings and hard
constraints stay fixed for the whole loop. Working hypotheses belong in Loop
Memory.

## Install and connect

Requires Node.js 18 or newer. Build the core once from a checkout, then
initialize it in an existing project. These PowerShell commands use the built
entrypoint directly.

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

For direct Claude MCP access, register the build once in the project:

```powershell
claude mcp add loopforge -- node "$Core" mcp --workspace "$Project"
```

Use `--client codex` with `codex mcp add` for Codex. With the adapter, skip
manual registration and pass `--loopforge-cli "$Core"`.

`init` keeps an existing policy and skill. When it reports `Stale:`, back up
local skill edits before using `--force`; `loop_policy.json` is preserved
either way, so compare an old policy with the
[current template](./loopforge/loop_policy.json) before upgrading. CLI
commands, file locations and recovery are covered in the
[package guide](./loopforge/README.md#install-and-connect).

## A typical loop

1. Start from the prompt your supervisor delivers, or with direct MCP call
   `loopforge_status(view="all")` and resume an existing loop or start a new
   one.
2. Make one coherent change in the workspace.
3. Inspect the workspace and the observations from configured commands.
4. Call `loopforge_next` with a top-level `evaluation` or `recovery`.
   Inside `evaluation`, set `decision` to `continue` with `next_context`,
   `complete`, or `blocked` with a `blocker`. Include `memory_patch` only
   when memory changes. To review a new instruction before deciding,
   send `currentUserInstruction` alone first.
5. Read the receipt when returned. A successful hosted switch or stop ends the
   old conversation without a tool reply. A rejected attempt stays in the same
   round. If the outcome is unknown, check `view="session"` and `view="history"`
   before repeating work.

For examples, call `loopforge_status(view="help")` with an optional `topic`
of `memory`, `opening`, `inputs`, `history` or `compare`.
You can also pass a topic alone. In a hosted session, `{"section":"revisit"}`
lists review marks and `{"select":"details"}` reads the current work snapshot.
Standalone clients include `loopId` for these two reads.
Field shapes come from the live MCP schema. Standalone clients can check
`guidanceId` in result metadata.

## Version notes

New loops use policy version `"18"` and Loop Store schema 3. Invalid policy
values, or more than 12 distinct criteria by default, fail before the loop
starts. Older transaction formats are legacy and never migrated; schema 1 and
2 store directories report `legacy_store` and stay untouched. Start new work
with a new loop ID.

## What LoopForge does not do

- It does not interpret the coding task or replace the Agent's planning.
- It does not treat a claim, summary or Loop Memory entry as machine evidence.
- It does not infer progress from conversation text or host memory.
- It does not choose a recovery target or restore the workspace on its own.
- It does not guarantee that a completed loop produced a correct result.

## License

MIT
