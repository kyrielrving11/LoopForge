# LoopForge

[简体中文](./README.zh-CN.md) · [Design](#design) · [Core features](#core-features) · [Run the examples](#run-the-examples) · [Connect your agent](#connect-your-agent) · [Integration guide](./loopforge/README.md)

**LoopForge is a local runtime for long-horizon coding tasks.** It lets an
agent work toward one goal across conversations, revise its plan as it
learns and check progress round by round. Connect over MCP or use the
TypeScript API.

## In round 201, can the agent still see the original requirement?

Imagine asking an agent to change a CSV converter while preserving one
property. Exporting and reimporting the data must give you the same values.
The agent may change encodings, rewrite the parser and add tests. The
round-trip requirement still applies.

In this [201-round scripted test](./loopforge/src/tests/objective-refinement.test.ts#L56-L113),
the driver requests a fresh conversation every three rounds. Here's an
excerpt from the prompt for round 201.

```text
## LoopForge Round 201
…
- [`cr-dcdd2222`] Round trip
…
Task and acceptance: loopforge_status(view=current, select=task)
```

The script checks that every prompt includes `Round trip` and that the
original task remains available on demand in every round. Whether a model
will follow that requirement for 201 rounds needs testing on real tasks.

## Design

**LoopForge tracks task progress independently of the conversation.**
The user sets the [goal, acceptance criteria and hard constraints](./loopforge/src/loop-compiler.ts#L139-L167)
at the start. The agent plans, edits code and runs tools. It submits a
**round** when a piece of work is ready for review. One conversation can
span many rounds, with no preset round limit. When the agent switches
conversations, LoopForge builds the opening prompt from the local
[task history](./loopforge/src/history.ts) and the current work in progress.

LoopForge keeps **user requirements, agent judgments and tool observations**
separate. In the CSV example, preserving values on a round trip is a
requirement. A possible encoding error is a hypothesis. Exit code 1 from
a test run is an observation. The agent can revise its hypothesis while the
original requirement and the recorded test result remain available.

## How can the plan change while the goal stays fixed?

A separate [eight-round MCP simulation](./loopforge/src/tests/long-horizon-verify.test.ts#L170-L377)
follows a TypeScript string library task. Every exported function needs tests.

| Round | What the agent does | What carries forward |
| --- | --- | --- |
| 1 | Chooses an ESM configuration and writes a plan. | The plan and the technical decision become separate memory entries. Each records the round that last changed it. |
| 2 | Reports that `capitalize` fails on empty input, revises the plan and requests a new conversation. | Round 3 opens with the ESM decision from round 1, the revised plan from round 2 and the original testing requirement. |
| 6 | A required check blocks completion. On retry, the agent chooses to continue and removes the ESM note. | Round 7 keeps the plan and the testing requirement. Both the rejected memory update and the retired note stay out of the prompt. |
| 8 | Requests completion again. The check passes and the task ends. | The history lets you compare agent reports with Git changes and command results for each round. |

## Core features

- **Round handoffs.** With [`loopforge_next`](./loopforge/README.md#round-results),
  the agent can continue, request completion or stop with a specific blocker.
  When continuing, it uses `same_invocation` or `fresh_invocation` to
  [choose whether to switch conversations](./loopforge/src/context-boundary.ts).
  LoopForge includes hard constraints, the handoff and selected notes in
  the [next prompt](./loopforge/src/prompt-assembler.ts).
- **Agent-managed memory.** The agent can use `loopforge_dream` to revise
  [Loop Memory](./loopforge/src/loop-memory.ts) mid-round. It can show a
  note once in the next round, keep it visible or leave it available on
  demand. Revisions and cited sources remain traceable.
- **Completion checks.** The default policy observes Git changes only.
  If a [required after-command](./loopforge/README.md#evidence-and-acceptance)
  fails, LoopForge rejects `complete` and the agent retries the same round.
  Passing checks alone cannot establish that the code meets the user's needs.
- **Reviewable history.** [Replay](./loopforge/src/replay.ts) and
  [Explain](./loopforge/src/explain.ts) read the same committed history.
  Find rounds by file path, command ID or memory ID and compare what the
  agent reported with what the tools observed.
- **Assistance and recovery.** When an [operator channel](./loopforge/src/operator-assistance.ts)
  is available, the agent can pause for an answer and continue the same
  attempt. To redo work, the agent selects a [checkpoint](./loopforge/README.md#recovery-and-durable-history).
  LoopForge restores and verifies the workspace and Git state.

## Run the examples

You'll need Git, Node.js 18 or newer and npm. No model or API key is required.

```sh
git clone https://github.com/kyrielrving11/LoopForge.git
cd LoopForge/loopforge
npm ci
npm run build:dev
node --test dist/tests/objective-refinement.test.js
node --test dist/tests/long-horizon-verify.test.js
node dist/tests/measure-history-query.js
```

The first two test commands check task continuity and run the eight-round
simulation, respectively. The simulation uses the real MCP server in a
temporary Git repository. Look for `R2:L1 → R3:L2 → R4:L1` in the
`Context path` line. Round 3 opens a new conversation and round 4 keeps it.

The last command [queries synthetic histories](./loopforge/src/tests/measure-history-query.ts)
of 10, 100 and 1,000 rounds. Looking up the round 1 decision by memory ID
`origin` returned a 736-byte `replaySparse` response at each size in 4.2.0.
This measures MCP response text in UTF-8. Query latency and model token
use require separate measurements.

### An open question

**When new evidence overturns an earlier diagnosis, which helps an agent
avoid repeating the mistake dozens of rounds later — revising the original
memory or appending a correction?**

Suppose the agent blames misaligned CSV columns on character encoding.
A minimal test case later shows that the parser treats a comma inside
quotes as a delimiter. Twenty rounds later, the same test fails again.
Does the agent inspect the parser first or change the encoding again?

[Loop Memory](./loopforge/README.md#memory-controls-in-420) lets
the agent mark a judgment for review, cite sources and revise an entry.
The [version history](./loopforge/src/tests/b2-memory.test.ts#L140-L269)
tracks revisions and their cited sources. To test the two strategies, hold
the model, task and context budget fixed. Have one group revise the entry
and the other append the same correction. Compare what the agents check
first and how often they edit code based on the old diagnosis.

## Connect your agent

| Setup | Start here |
| --- | --- |
| Claude Code with the adapter | The [adapter](https://github.com/kyrielrving11/LoopForgeAdapter#quick-start-from-source) manages the connection and conversation switches. |
| Direct MCP with Claude Code, Codex or another client | [Install and connect](./loopforge/README.md#install-and-connect), then follow the [Forge skill](./loopforge/skills/forge/SKILL.md). The client handles conversation switches. |
| Embedded TypeScript runtime | See the [TypeScript API](./loopforge/README.md#typescript-api) and [trusted input rules](./loopforge/README.md#received-inputs-and-current-work-in-420). |

<details>
<summary>Connect Claude Code or Codex on Windows</summary>

Open PowerShell in the `LoopForge/loopforge` directory you built above.
Replace the sample path with your project directory.

```powershell
$Core = (Resolve-Path ./dist/cli.js).Path
Set-Location 'C:\work\my-project'
$Project = (Get-Location).Path
node $Core init --client claude --workspace $Project
node $Core doctor --json
claude mcp add loopforge -- node "$Core" mcp --workspace "$Project"
```

For Codex, use `--client codex` and `codex mcp add`. With the adapter,
skip manual registration and pass `--loopforge-cli "$Core"` to the adapter.

`init` preserves existing policies and skills. If it reports `Stale:`, back
up local skill edits before using `--force`. An existing `loop_policy.json`
is always preserved. Compare it with the [current template](./loopforge/loop_policy.json)
before upgrading.

</details>

[MCP workflow and resume](./loopforge/README.md#mcp-workflow) · [Loop Memory](./loopforge/README.md#memory-controls-in-420) · [Policy and storage versions](./loopforge/README.md#policy-and-storage) · [MIT license](./LICENSE)
