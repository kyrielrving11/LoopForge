# LoopForge

[简体中文](./README.zh-CN.md) · [Design](#design) · [Core features](#core-features) · [Run the examples](#run-the-examples) · [Connect your agent](#connect-your-agent) · [Integration guide](./loopforge/README.md)

**LoopForge is a local runtime for long-horizon coding tasks.** It lets an
agent advance the same goal across conversations, revise its plan as it
learns and check the work round by round. You can connect through MCP or
the TypeScript API.

## In round 201, can the agent still see the original requirement?

Suppose you ask an agent to change a CSV converter, requiring that data
stays consistent after export and reimport. It may then adjust the
encoding, rewrite the parsing logic and add tests. The implementation can
change; the original acceptance requirement still applies.

In this [201-round test](./loopforge/src/tests/objective-refinement.test.ts#L56-L113),
the script requests a new conversation every 3 rounds. Below is an excerpt
from the round 201 prompt.

```text
## LoopForge Round 201
…
- [`cr-dcdd2222`] Round trip
…
Task and acceptance: loopforge_status(view=current, select=task)
```

## Design

**Task progress and conversation context are managed separately.** At the
start of a task, the user sets the [goal, acceptance criteria and hard constraints](./loopforge/src/loop-compiler.ts#L139-L167).
The agent plans, edits code and runs tools itself, submitting a piece of
independently checkable work as a **round**. One conversation can advance
many rounds, with no preset round limit. When switching conversations,
LoopForge generates a new opening prompt from the locally saved
[task history](./loopforge/src/history.ts) and the current work state.

LoopForge separates **user requirements, agent judgments and tool
observations**. In the CSV task, "data stays consistent after a round trip"
is an acceptance requirement, "it may be an encoding issue" is a judgment
to verify, and "the test command exited with code 1" is an observation.
The agent can revise its own judgment while the original requirement and
the recorded test results remain available.

## How can the plan change while the goal stays fixed?

Below is another [eight-round MCP simulation](./loopforge/src/tests/long-horizon-verify.test.ts#L170-L377).
The task is to build a TypeScript string utility library, with tests
required for every exported function.

| Progress | What carries forward |
| --- | --- |
| Round 1: the agent chooses the ESM configuration and writes a development plan. | The plan and the technical decision are stored as separate memory entries, each keeping its source round. |
| Round 2: the agent reports that `capitalize` fails on empty input, revises the plan and requests a new conversation. | Round 3 sees the round 1 ESM decision, the revised plan from round 2 and the original testing requirement at the same time. |
| Round 6: the completion request fails the required check. On retry, the agent chooses to continue working and removes the ESM configuration note. | Round 7 still has the plan and the testing requirement. The rejected memory update from last time did not take effect, and the removed note no longer appears. |
| Round 8: the script submits the completion request, the check passes and the task ends. | Readers can look back at each round's agent report, Git changes and command results to verify the basis of each step. |

## Core features

- **Round handoffs.** With [`loopforge_next`](./loopforge/README.md#round-results),
  the agent chooses to continue, request completion, or state a blocker
  and stop. When continuing, it uses `same_invocation` or `fresh_invocation`
  to [choose whether to switch conversations](./loopforge/src/context-boundary.ts).
  LoopForge compiles the hard constraints, the handoff and selected memory
  into the [next round's prompt](./loopforge/src/prompt-assembler.ts).
- **Proactive memory management.** Mid-round, the agent can use
  `loopforge_dream` to revise [Loop Memory](./loopforge/src/loop-memory.ts).
  Each note can be shown only in the next round, kept visible, or left for
  lookup on demand. Revision records and cited sources remain traceable.
- **Completion checks.** By default only Git changes are observed. Once
  [required after-commands](./loopforge/README.md#evidence-and-acceptance)
  are configured, a failing command blocks `complete` and the agent stays
  in the round to retry. Even when the checks pass, whether the code meets
  the requirements still needs independent evaluation.
- **Reviewable history.** [Replay](./loopforge/src/replay.ts) and
  [Explain](./loopforge/src/explain.ts) read the same committed history.
  You can find relevant rounds by file path, command ID or memory ID and
  compare the agent's report with the observations recorded at the time.
- **Operator assistance and recovery.** When an [operator assistance](./loopforge/src/operator-assistance.ts)
  channel is available, the agent can pause to ask a question and continue
  the same attempt once it gets an answer. To redo work, the agent selects
  a [checkpoint](./loopforge/README.md#recovery-and-durable-history);
  LoopForge restores and verifies the workspace and Git state.

## Run the examples

You'll need Git, Node.js 18 or newer and npm. The commands below need no
model or API key.

```sh
git clone https://github.com/kyrielrving11/LoopForge.git
cd LoopForge/loopforge
npm ci
npm run build:dev
node --test dist/tests/objective-refinement.test.js
node --test dist/tests/long-horizon-verify.test.js
node dist/tests/measure-history-query.js
```

The first two test commands run the objective-and-constraints test and the
eight-round simulation, respectively. The eight-round simulation uses the
real MCP server and a temporary Git repository. In the `Context path`
output, `R2:L1 → R3:L2 → R4:L1` means round 3 starts a new conversation
and round 4 continues using that conversation.

The last command runs the [history query](./loopforge/src/tests/measure-history-query.ts).
In synthetic histories of 10, 100 and 1,000 rounds, looking up the round 1
decision by memory ID `origin` gave a 736-byte `replaySparse` response all
three times. This measures the size of the MCP text returned by 4.2.0;
query latency and model token use need separate measurement.

### An open question

**After new evidence overturns an old judgment, which better prevents the
agent from repeating the same mistake dozens of rounds later: revising the
original memory, or appending a correction?**

Suppose the agent first blames misaligned CSV columns on character
encoding. Later, a minimal reproduction case shows the parser treats a
comma inside quotes as a delimiter. 20 rounds later, the same case fails
again: does the agent check the parsing logic first, or change the encoding
again?

[Loop Memory](./loopforge/README.md#memory-controls-in-420) lets the
agent mark judgments for review, cite sources and revise entries. The
[version history](./loopforge/src/tests/b2-memory.test.ts#L140-L269)
lets you trace each revision and its basis. A workable experiment is to
fix the model, task and context budget, have two groups of agents record
the same correction in the two ways above, and then compare what they
check first and the share of cases where they still edit code based on the
old judgment.

## Connect your agent

| Setup | Start here |
| --- | --- |
| Claude Code with the adapter | [Adapter user guide](https://github.com/kyrielrving11/LoopForgeAdapter/blob/main/docs/USER-GUIDE.md). The adapter manages the connection and conversation switches. |
| Direct MCP with Claude Code, Codex or another client | [Install and connect](./loopforge/README.md#install-and-connect) to initialize the project and register the MCP server, then read the [Forge skill](./loopforge/skills/forge/SKILL.md). The client is responsible for switching conversations. |
| Embed the runtime in an application | See the [TypeScript API](./loopforge/README.md#typescript-api) and [trusted input rules](./loopforge/README.md#received-inputs-and-current-work-in-420). |

<details>
<summary>Connect Claude Code or Codex on Windows</summary>

Open PowerShell in the `LoopForge/loopforge` directory you built above.
Replace the sample path with your actual project directory.

```powershell
$Core = (Resolve-Path ./dist/cli.js).Path
Set-Location 'C:\work\my-project'
$Project = (Get-Location).Path
node $Core init --client claude --workspace $Project
node $Core doctor --json
claude mcp add loopforge -- node "$Core" mcp --workspace "$Project"
```

For Codex users, replace `--client claude` with `--client codex` and
`claude mcp add` with `codex mcp add`. With the adapter, skip the final
manual registration and pass `--loopforge-cli "$Core"` to the adapter.

`init` preserves existing policies and skills. When it reports `Stale:`,
back up local skill edits first, then consider using `--force`. An
existing `loop_policy.json` is always preserved; when upgrading, compare
it with the [current template](./loopforge/loop_policy.json).

</details>

[MCP workflow and resume](./loopforge/README.md#mcp-workflow) · [Loop Memory](./loopforge/README.md#memory-controls-in-420) · [Policy and storage versions](./loopforge/README.md#policy-and-storage) · [MIT license](./LICENSE)
