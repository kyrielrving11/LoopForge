# Evidence and Acceptance

This reference explains concepts. The live prompt, its `guidanceId`, the
`tools/list` schema, and the MCP server instructions are authoritative for
applicability, legal shapes, real ids, limits, and usable commands. This file
is not a second rule set.

## Evaluation field groups (conceptual)

- **Required:** `outcome`, `should_continue`, and `memory_patch`. A continuing
  round also requires `next_context`; a stopping round must omit it.
- **Reports:** `output_summary`, `execution_report` (including its one `claims`
  channel), `worker_results`, and `no_change_reason`.
- **State transitions:** `discovered_constraints` and `retracted_constraints`
  (Agent-discovered constraints only; operator criteria and hard constraints
  are immutable).
- **Cognition:** `memory_patch` — the one Loop Memory channel. It adds or
  replaces entries by id and removes existing ids; `{}` is a legal no-op
  ("checked; nothing durable changed"). It applies atomically only when the
  round commits.
- **Context:** `next_context` — `same_invocation` continues this conversation;
  `fresh_invocation` starts the next one clean. Required while continuing,
  omitted when stopping.
- **Lifecycle:** `blocker` (required only when `outcome` is blocked),
  `objective_refinement`, and `gate_ids`.

An OPTIONAL field is included only when its event actually happened; the
required contract fields are never optional. The tool schema decides current
applicability and the exact legal shape. Reports feed the committed record,
replay, and explain; they never become machine evidence.

## Operator acceptance bindings

The Operator declares immutable `criterion_bindings` once at loop start. Each
binding names one success criterion and the configured, enabled, after-capable
commands that machine-check it. The Agent cannot add, change or remove a
binding.

Every round, LoopForge evaluates EVERY binding from that round's after
observations and persists the result in `EvidencePosture.acceptance`:

- `verified`: every bound command passed under an observable Git boundary and
  the binding's command configuration is unchanged since loop start.
- `insufficient`: no observation, a reconfigured command, an indeterminate
  command status, or an unobservable Git boundary.
- `contradicted`: a bound command failed, or its entrypoint changed during the
  round.

Acceptance produces facts and deterministic labels only; it never rejects a
round. Strictness comes from configuring a bound command as `required: true`:
the existing verification rule rejects a success claim when required command
evidence did not pass. A success stop whose bindings are not all `verified` is
labelled `incomplete`; it is a label, not a rejection. An unbound criterion
stays an Agent claim.

There is no per-round Agent contract. The prompt does not require work items or
acceptance proposals. `execution_report.claims` is advisory: it cites real
`cr-` criterion ids from the prompt; unknown or stale entries are dropped with a
diagnostic and a claim never verifies anything by itself.

## Evidence commands

Bound criteria are backed by commands the **operator** configures in
`loop_policy.json`. The Agent never declares one and does not discover project
scripts to invent one.

The live policy and tool schema own the executable/argument form, workspace
confinement, phase, timeout, output cap, success exit codes, and configuration
hash. `loopforge doctor` statically checks configured commands and never
executes one. A command disabled or reconfigured after loop start does not
rewrite a historical observation; it makes the current binding read
`insufficient` and appears as a capability warning.

A command's **entrypoint** is the file it names plus `package.json` when a
package manager runs it. It must already be part of the workspace when the
round starts and must not change during the round that runs it. The runtime
records and compares those files; a changed entrypoint makes the observation
untrustworthy. Do not author the verification script inside the round you
expect it to verify.

To keep a script that must survive a rollback, make it part of the committed
workspace before the round that depends on it. Restoring to an earlier
checkpoint discards work the target boundary did not already carry.

## IDs and Agent judgment

Prompts render stable IDs beside criteria (`cr-*`) and constraints (`c-*`). Use
those ids where a field asks for a reference. Never invent one; when an id is
absent, omit the field rather than guessing.

LoopForge validates structure, command bindings, and references. It does not
judge whether a criterion is phrased well, whether a command semantically
matches a criterion, or whether a command is the "right" acceptance test. Those
remain Agent and operator judgment.
