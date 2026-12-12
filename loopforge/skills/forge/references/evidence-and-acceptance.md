# Evidence and Acceptance

This reference explains concepts. The live prompt, its `guidanceId`, the
`tools/list` schema, and the MCP server instructions are authoritative for
applicability, legal shapes, real ids, limits, and usable commands. This file
is not a second rule set.

## Evaluation field groups (conceptual)

- **Required:** `outcome`, `should_continue`, and `memory_patch`. A continuing
  round also requires `next_context`; a stopping round must omit it.
- **Reports:** `output_summary`, `claims` (top-level, advisory), and
  `worker_results`.
- **State transitions:** `discovered_constraints` and `retracted_constraints`
  (Agent-discovered constraints only; operator criteria and hard constraints
  are immutable).
- **Cognition:** `memory_patch` — the one Loop Memory channel. It adds or
  replaces entries by id and removes existing ids; `{}` is a legal no-op
  ("checked; nothing durable changed"). It applies atomically only when the
  round commits. `loopforge_dream` rewrites the same channel inside the held
  round without advancing it. Only an applied dream returns a new handle. See
  the tool schema for delivery and limits. Recovery discards held dreams.
- **Context:** `next_context` — `same_invocation` continues this conversation;
  `fresh_invocation` starts the next one clean. Required while continuing,
  omitted when stopping.
- **Lifecycle:** `blocker` (required only when `outcome` is blocked) and
  `objective_refinement`.

An OPTIONAL field is included only when its event actually happened; the
required contract fields are never optional. The tool schema decides current
applicability and the exact legal shape. Reports feed the committed record,
replay, and explain; they never become machine evidence.

## Operator criterion bindings

The Operator declares immutable `criterion_bindings` once at loop start. Each
binding names one success criterion and configured, enabled, after-capable
command ids. The Agent cannot add, change or remove a binding.

Bindings are declaration metadata. The runtime renders each one beside its
criterion as `verify_with` and never labels the criterion, evaluates bindings
per round, freezes command hashes or derives a stop reason from them.
Strictness comes only from a command's own `required: true` flag: the round gate
rejects a success claim contradicted by a failed required after-phase command.
An unbound criterion stays an Agent claim.

There is no per-round Agent contract. The prompt does not require work items or
acceptance proposals. The top-level `claims` channel is advisory: it cites real
`cr-` criterion ids from the prompt; unknown or stale entries are dropped with a
diagnostic and a claim never verifies anything by itself.

The evidence posture is a pure observation: command status/exit code/`required`,
three-state `entrypointChanged`, workspace delta and inter-round drift. It
carries no status, success boolean, acceptance label or findings. A `completed`
stop passed the round gate; it is not a proof of correctness.

## Evidence commands

Bound criteria are backed by commands the **operator** configures in
`loop_policy.json`. The Agent never declares one and does not discover project
scripts to invent one.

The live policy and tool schema own the executable/argument form, workspace
confinement, phase, timeout, output cap, success exit codes, and configuration
hash. `loopforge doctor` statically checks configured commands and never
executes one. A command disabled or reconfigured after loop start does not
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

## IDs and Agent judgment

Prompts render stable IDs beside criteria (`cr-*`) and constraints (`c-*`). Use
those ids where a field asks for a reference. Never invent one; when an id is
absent, omit the field rather than guessing. New Loop Memory IDs, by contrast,
are yours to choose.

LoopForge validates structure, command bindings, and references. It does not
judge whether a criterion is phrased well, whether a command semantically
matches a criterion, or whether a command is the "right" acceptance test. Those
remain Agent and operator judgment.
