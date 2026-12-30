# Evidence and Acceptance

Use the live prompt, `tools/list` and MCP server instructions for current
fields, limits and commands. Standalone clients can detect changed guidance
from the `guidanceId` in result metadata.

## Evaluation field groups (conceptual)

- Each evaluation carries `decision`. Use `continue` for
  progress, `complete` for the entire task or `blocked` with a concrete
  `blocker` when work cannot proceed. Omit `blocker` in the other cases.
- Optional reports include `output_summary` and `worker_results`. Only
  a continuation may request `memory_patch.show_next`.
- **Cognition:** `memory_patch` — the one Loop Memory channel. It adds or
  replaces entries by ID, removes entries, sets visibility, bookmarks versions
  and selects opening material. Omit it when nothing
  changed. It applies atomically only when the
  round commits. `loopforge_dream` rewrites the same channel inside the held
  round without advancing it. Only an applied dream changes the work version. See
  the tool schema for delivery and limits. Recovery discards held dreams.
- **Context:** `next_context` — `same_invocation` continues this conversation;
  `fresh_invocation` starts the next one clean. Required while continuing,
  omitted when stopping.

An OPTIONAL field is included only when its event actually happened; the
required contract fields are never optional. The tool schema decides current
applicability and the exact legal shape. Reports feed the committed record,
replay, and explain; they never become machine evidence.

## Operator criterion bindings

At startup the operator may supply `criterionBindings` on `loopforge_start`.
The stored acceptance uses `criterion_bindings`. Each
binding names one success criterion and configured, enabled, after-capable
command ids. The Agent cannot add, change or remove a binding.

Bindings are declaration metadata. Look for `criterion_bindings` in the task
declaration and `verify_with` in the optional state file. Binding a command
leaves its `required` setting unchanged. A non-passing required after-command
can veto `complete` even without a binding. A retry retains earlier Dreams.
Neither reporting progress nor sending a reply requires any change to
the operator criteria or initial requirements.

The evidence posture is a pure observation: command status/exit code/`required`,
three-state `entrypointChanged`, workspace delta and inter-round drift. It
carries no status, success boolean, acceptance label or findings. A `completed`
stop passed the round gate; it is not a proof of correctness.

## Evidence commands

The **operator** configures evidence commands in `loop_policy.json`. Run
appropriate project tests as needed. A manual run does not register an
evidence command or replace the configured after-check.

The live policy and tool schema own the executable/argument form, workspace
confinement, phase, timeout, output cap, success exit codes, and configuration
hash. Plain `loopforge doctor` checks configured commands without running them.
The explicit `--repeat-command NAME` diagnostic can execute a command twice.
Use it only when repeating that command is safe. A command disabled or reconfigured after loop start does not
rewrite a historical observation; it appears as a current capability fact.

A command's **entrypoint** is the file it names plus `package.json` when a
package manager runs it. The runtime compares those files with the round-start
baseline and records `entrypointChanged` as `true`, `false` or `null` (unknown).
It is a fact, never a rejection: changing an entrypoint is allowed, but the
observation states that it changed. Do not author the verification script
inside the round you expect it to verify if you want a clean entrypoint fact.

To keep a script that must survive a rollback, make it part of the committed
workspace before the round that depends on it. Restoring to an earlier
checkpoint discards work the target boundary did not already carry.

## Reading a submission

Use the live `submission_receipt` for the attempted action. A rejection
has `entered_history=false`. Read `view="current", select="details"` for
its details. `loopforge_status(view="session")` reports the latest committed
`last_submission` when available. Standalone clients include `loopId`.
Check `record`, `disposition` and
`entered_history`. A rollback directive has its own record. If a successor
could not be prepared, check whether the previous evaluation already committed
before asking the lifecycle owner to resume. Never repeat an external effect
solely because a reply was lost.

## IDs and Agent judgment

Read `view="current", select="task"` for `task.initial.success_criteria` and
the current requirement references. The prompt may show only a link to the
criteria. Copy IDs from the relevant read or the optional state file. New
Loop Memory entries get an ID automatically. Supply one when another part
of the same patch needs to reference it.

LoopForge validates structure, command bindings, and references. It does not
judge whether a criterion is phrased well, whether a command semantically
matches a criterion, or whether a command is the "right" acceptance test. Those
remain Agent and operator judgment.
