# LoopForge agent instructions

This file is the working contract for agents changing this repository. It holds
only boundaries that the compiler, tests, or source comments cannot enforce.
Behavior is specified by the code, the tests under `loopforge/src/tests/`, and
the typed comments in `loopforge/src/protocol.ts`; read those before changing a
boundary. Do not grow this file with behavior that a test can state instead.

## Non-negotiable rules

- TypeScript only.
- Node.js 18 or newer.
- Zero runtime dependencies.
- The npm package lives in `loopforge/`; its version comes only from
  `loopforge/package.json`.
- Preserve user changes in a dirty worktree.
- Edit `loopforge/src/protocol.ts` before changing protocol fields, then run the
  build to regenerate `loopforge-protocol.json` and `loopforge/dist/`.
- Do not reintroduce removed capabilities: MCP Tasks, prompt-technique routing,
  automatic memory discovery, PromptCraft vault writes, Markdown lineage
  fallback, `LoopProjection`/todo/handoff, automatic phase milestones,
  external-context injection, Agent revision/retraction of operator
  acceptance, `prompt_requests`, custom progress snapshots/selectors, the
  delegation journal, Agent Round Contract (`round_contract`, `rc-`/`rci-`),
  LoopForge-derived Working Memory, open questions / `wrong_assumptions` /
  `subtask_boundary` / `retroactiveClaims`, sub-goals (`sg-`,
  `emerged_subtasks`, `subgoal_updates`), automatic preservation of
  abandoned-branch discoveries, or the per-round `submission_guidance`
  payload. `objective_refinement` is a supported field again in 4.0.6: it
  evolves only the WORKING objective text and never the operator acceptance,
  criteria or hard constraints.

## Boundaries

### 1. One factual source, one cognitive source

Committed typed round documents and committed governance event documents in the
Vault are the only factual source. Compiling never writes the Vault; only
`RoundTransactionCoordinator` commits a round, and only the governance event
store appends a reject/terminate/cancel decision. `CommittedRoundView` and the
governance projection are the only history interpretation and
`loadCommittedHistory` the only runtime read path; compile, projections, gates,
audit, explain, replay and metrics share that window. Governance events never
advance the round cursor, enter a branch walk, or become round history.
`CanonicalLoopState` is compiled from committed facts. Work decomposition never comes from a parallel notion of
progress. Replay, Audit, Metrics and Explain are read-only views: they must not
write history or derive an independent rule.

The ONE cognitive source is the Agent's committed `memory_patch` — required on
every evaluation and on every committed rollback directive (`{}` is a legal
no-op: "checked; nothing durable changed").
`LoopMemoryView` is the deterministic replay projection over the current branch,
never a second store, never summarized, ranked or semantically classified by
LoopForge, and never an input to a gate, success, acceptance or machine
evidence. LoopForge never reads, imports, exports or writes host-native memory
(CLAUDE.md/AGENTS.md or provider memory); host memory is the host's environment,
not a LoopForge fact, and Loop Memory is never mirrored into it.

### 2. Stable identity only

Relationships use stable IDs, explicit references, normalized-exact text, or a
content hash. Never reintroduce similarity matching or fuzzy identity.

### 3. Agent reports are claims, never machine evidence

`SelfEvaluation.outcome`, `execution_report` (including its one `claims`
channel), `output_summary`, `worker_results`, `no_change_reason`,
`objective_refinement` and Loop Memory text are Agent claims/declarations. A
read surface names them `agentSuccessClaim`/`agentOutcome` or labels them as
reports; it never displays them as machine evidence. There is no Agent-reported
test count: command observations are the test fact (`tests_reported` was
removed). Loop Memory is a declaration, never an instruction or evidence.

`machineBackedSuccess` has exactly ONE definition and ONE source: the
verification gate's `VerificationResult`, derived from an effective success
claim plus an untampered passed after-phase command. It is persisted only inside
the round's `EvidencePosture`; no consumer re-derives it. `completed` remains
the Agent's stop declaration passing the existing gates, not a machine
verification verdict.

A success claim needs an independent machine observation, normally a passed
after-phase command whose entrypoint and configuration are untampered.
`no_change_reason` is an escape only when no verification command is configured.
A configured provider always records its outcome, including `unavailable`,
`timeout`, `error` and `aborted`; never filter a failed observation out.

### 4. The submission handle is a derived projection

`submissionHandle` is never persisted and never enters a prompt, receipt, state
file or transaction. Compare it exactly with the held snapshot before
payload validation, queueing or lease renewal, and re-check it inside the queue.
A stale handle has zero side effects. `transactionId` derives from `promptHash`,
so embedding the handle in a prompt would be circular. The handle is not a
security token: the session lease plus exact comparison remain the authority.
Responses and transaction recovery stay idempotent; an old handle never
re-submits a committed round.

### 5. Recovery and checkpoints are not history or progress

Recovery is a first-class action, not an evaluation: it fabricates no evaluation
and bypasses ordinary verification of the abandoned work. A checkpoint is
recovery material; its authority is the `CheckpointRef` inside the transaction
snapshot, never a manifest alone. LoopForge never chooses a recovery target or
changes the workspace on its own: only a committed Agent recovery directive
executes a restore. A restore is not round progress and never satisfies a
redo-time verification check. A rollback directive is never overwritten by its
redo.

### 6. Operator criterion bindings are facts and labels, not a gate

The Operator declares immutable `criterion_bindings` once at loop start: each
binds one success criterion to configured, enabled, after-capable commands.
The runtime validates structure and references, freezes every bound command's
configuration hash at start, and evaluates EVERY binding on EVERY round from
that round's after observations into `EvidencePosture.acceptance` (`verified` /
`insufficient` / `contradicted`). It never judges whether a command is the
"right" acceptance test, never rejects, terminates or blocks a round, and never
renames a criterion. Strictness comes only from the existing `required: true`
command rule in the verification gate; a bound-but-not-required failure is a
recorded fact. A success stop whose bindings are not all `verified` is labelled
`incomplete`, not rejected. An unbound criterion stays an Agent claim.

Operator criteria and hard constraints are immutable; the Agent may retract only
an active Agent-discovered constraint. There is no per-round Agent contract and
no Agent work-item ledger: the Agent's plan belongs in Loop Memory.

### 7. Each fact has one home; the prompt is this round's action surface

The prompt is the round's action surface, pushed per round: position
(round/attempt/context mode/invocation duration), what changed since the last
action, hard-constraint red lines, every active normative id, the Agent's Loop
Memory, a submission contract and pointers. It carries no field semantics, no
historical narrative and, in a continuing invocation, no unchanged governance
prose. A fresh (L2) prompt states the completion steps, the full submission
contract and the round-boundary rules once per conversation; a continuing
invocation (L1/L0) already holds them — and the MCP instructions carry the
same rules — so it gets a one-line submit contract, a one-line lost-invocation
check and the bare state-file path. The state file is a derived pull reference, never
authority: governance text and provenance, the dual-axis criterion table,
recent evidence, recovery lineage, invocation facts, capability/binding hashes
and finding history. It never carries the Loop Memory body, field semantics,
round instructions or rule prose. Loop Memory is the only cognition channel.
The tool schema carries field meaning (see §8).

Machine Evidence is the previous committed round's persisted `EvidencePosture`.
It is protected, declares no normative ids and is never re-derived by a read
surface. L2 renders a compact previous-round block; L1 renders a one-line
delta; L0 renders none. A clean retry may add the rejected attempt's transient,
clearly `not committed` posture; it describes that attempt, not the workspace.

Context boundary and density: `fresh_invocation` ⇒ L2, `same_invocation` ⇒ L1,
`same_round_retry` ⇒ L0. The boundary decides density; density never decides the
boundary. Every continuing round states the Agent's `next_context`:
`"same_invocation"` continues the current invocation
(`same_invocation / agent_continuation`); `"fresh_invocation"` starts the next
round clean (`fresh_invocation / agent_requested`). A stopping round omits it.
The first round, a committed recovery redo, repeated same-check rejection
escalation and a host-declared lost invocation are fresh regardless of the
Agent's value. The artifact records
`invocationStartRound`; the header states when the invocation started and how
many rounds it has lasted. LoopForge does not read token counts, compression
events, provider summaries or cache state.

In L1/L0 the active governance ids render as a list plus
`→ <statePath>#governance`; hard constraints stay inline every round because
they are short, immutable and binding. With `state_file.enabled=false` the
prompt falls back to inline bodies — never a dangling pointer. The safety
premise of the id/pointer presentation is that inside one invocation governance
changes only through the Agent's own committed declarations, and the receipt
reports that effect.

Loop Memory is the Agent's declaration for this loop's current branch, rendered
in full in every prompt (empty is "0 entries"), never truncated by the budget
and never a gate input. When the host declares the in-context invocation lost
(`invocationLost`), LoopForge recompiles the SAME round and attempt as
`fresh_invocation / invocation_recovery` at L2; it is not a new round, attempt,
recovery or restore. LoopForge never reads or writes host memory; loop
continuity never depends on it.

The current user instruction is invocation input, not loop identity: it
projects into one prompt/artifact and never rewrites `session.task`,
`OperatorAcceptance`, criteria, hard constraints or goalId. The working
objective text may evolve only through a committed `objective_refinement`;
changing Operator Acceptance requires a new loop. The one prose source is
`src/round-guidance.ts`; the skill keeps definitions and pointers, never a
second copy of the executable rules.

### 8. `submission-guidance.ts` is the single source of field meaning

The `tools/list` schema, the prompt's minimal submission contract and the
receipt all read it. Fields are delivered through the tool schema, with
`GUIDANCE_ID` carried in the MCP instructions, the prompt header,
`PromptArtifact.guidanceId` and every prompt-bearing response — never as a
per-round guidance payload. Never keep a second copy of field semantics. The
full legal shape stays in guidance; optional fields are opportunities, not a
coverage checklist.

### 9. Empty, unknown and not-applicable are three different states

`[]` is an observed no-change; `null` is unknown; `not_applicable` means the
provider did not participate. `unknown` never reads as empty, as no-change or as
a pass, and never changes a context boundary or prompt density. An evidence
posture's `unknown` never degrades to `verified` or to an empty result. A commit
alone adds no change when content is unchanged.

### 10. Persistence boundaries

State writes are atomic and protected by owned locks. MCP mutations are
serialized per session and fenced by renewable cross-process leases. Derived
state is separate from committed rounds and from the session document. Schema
versions are boundaries: older documents are reported, never silently migrated
or dropped. An invalid policy is never merged over the defaults.

### 11. Evidence posture is a transaction projection, not a second store

`EvidencePosture` is derived ONCE by the coordinator from one round's raw
facts, persisted inside that round's result, and read by every surface. It is
not a second factual source and must never be re-derived by a read surface.
The acceptance snapshot inside it is the binding fact at commit time; later
policy or command-configuration changes must not rewrite it. Current
compile-time acceptance status is a separate `current verification capability`
projection. Rejected attempts keep a transient posture only in `RetryContext`;
it never enters the Vault or Loop Memory.

## Changing a boundary

Run from `loopforge/`:

```bash
npm run check
npm run build
npm test
npm pack --dry-run --json
npm run verify:artifacts
git diff --check
```

`npm pack --dry-run` runs `prepack` (`verify:artifacts` + build). In a dirty
worktree, run the inventory with `--ignore-scripts` and run the scripted prepack
in a clean mirror.

Add or rename a test so its name states the invariant. For stale handles,
invalid payloads, rejected/terminated attempts and pause/lease conflicts, assert
zero side effects: no Vault entry, session save, gate/checkpoint, metric or
round advance.

Put type and field meaning in `protocol.ts` comments. If a rule can be enforced
by a test, enforce it there instead of adding prose here.
