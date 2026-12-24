# LoopForge agent instructions

This file is the working contract for agents changing this repository. It holds
only boundaries that the compiler, tests, or source comments cannot enforce.
Behavior is specified by the code, the tests under `loopforge/src/tests/`, and
the typed comments in `loopforge/src/protocol.ts`; read those before changing a
boundary. Do not grow this file with behavior that a test can state instead.

## 4.2.0 implementation scope

The B0 commit preserves 4.1.8. Follow docs/next-core/v3/ENGINEERING.md
in batches. B1 adds explicitly received text and revisions through a
trusted local library boundary. No ambient discovery or acceptance edits.
An MCP relay cannot issue its own trusted identity. The older evaluation
fields, vetoes and context reasons below describe transition behavior until
B3–B5 replace them and their tests. B2 adds scoped watches and paged reads. Keep older
stores isolated and advertise only working capabilities.

## Non-negotiable rules

- TypeScript only.
- Node.js 18 or newer.
- Zero runtime dependencies.
- The npm package lives in `loopforge/`; its version comes only from
  `loopforge/package.json`.
- Preserve user changes in a dirty worktree.
- Edit `loopforge/src/protocol.ts` before changing protocol fields, then run the
  build to regenerate `loopforge-protocol.json` and `loopforge/dist/`.
- Do not reintroduce retired capabilities. A removed capability stays removed
  even under a new name or shape; these ten boundaries are the list:
  1. No machine-backed success or derived verdict — no success trajectory,
     recurring flag, machine status, stall rule or rejection counter /
     `max_rejections`.
  2. Agent reports are never evidence — no execution or file report, status,
     acceptance or finding field in the evidence posture.
  3. Operator Acceptance is immutable — the Agent never revises or retracts
     it.
  4. One cognitive source — Loop Memory only; no second memory projection or
     cognitive channel (questions, assumptions, task boundaries, sub-goals).
     Agent-requested operator assistance is external input recorded in the
     Vault, not a Loop Memory channel.
  5. No Agent work-item ledger — no Round Contract or contract-item state.
  6. One round gate with exactly two narrow vetoes — no extra gate modules or
     checks, no frozen binding hashes or per-round binding evaluation.
  7. One factual and progress source — committed documents only; no lineage
     fallback, parallel projection, phase milestone, delegation journal,
     custom progress snapshot/selector or preserved abandoned-branch
     discovery.
  8. The prompt is this round's action surface only — no prompt-technique
     routing, prompt requests or per-round guidance payload.
  9. No compatibility shims or migration — unknown fields are discarded with a
     diagnostic; older loops are reported as legacy, never migrated.
  10. No host or external integration — no host task API, automatic memory
      discovery, external vault writes or automatic external-context
      injection. Operator assistance is Agent-requested, Vault-recorded and
      delivered only into the held round; it is not host memory and not an
      automatic external-context channel.

## Boundaries

### 1. One factual source, one cognitive source

Committed typed round documents, committed governance event documents and
operator-assistance request/response records in the Vault are the only factual
source. Operator-assistance records are collaboration facts: they are not
rounds, governance events, history, machine evidence, Operator Acceptance or
Loop Memory. Compiling never writes the Vault; only
`RoundTransactionCoordinator` commits a round, and only the governance event
store appends a reject/cancel decision (`cancelled` is the only committed
terminal governance event). `CommittedRoundView` and the
governance projection are the only history interpretation and
`loadCommittedHistory` the only runtime read path; compile, projections, audit,
explain, replay and metrics share that window. Governance events never advance
the round cursor, enter a branch walk, or become round history.
`CanonicalLoopState` is compiled from committed facts. Work decomposition never comes from a parallel notion of
progress. Replay, Audit, Metrics and Explain are read-only views: they must not
write history or derive an independent rule.

The ONE cognitive source is the Agent's committed `memory_patch` — required on
every evaluation, on every committed rollback directive, and rewritable inside
the held round by `loopforge_dream` (`{}` is a legal no-op: "checked; nothing
durable changed"). A dream is not a second store or a second cognitive source:
its patch lives in the held transaction snapshot and commits atomically with
the round; a rollback directive discards it and commits `dreams: []`.
`LoopMemoryView` is the deterministic replay projection over the current branch,
never summarized, ranked or semantically classified by LoopForge, and never an
input to a gate, success, acceptance or machine evidence. Every view entry names
the round that last changed it (`(rN)`); the hash covers it. LoopForge never
reads, imports, exports or writes host-native memory (CLAUDE.md/AGENTS.md or
provider memory); host memory is the host's environment, not a LoopForge fact,
and Loop Memory is never mirrored into it. An operator answer is external input
relayed by the Agent: the Vault record is the authority, the canonical state and
state file are projections, and the answer is never auto-written into Loop
Memory or carried into a later round. The Agent may preserve a durable lesson
with its own `memory_patch`.

### 2. Stable identity only

Relationships use stable IDs, explicit references, normalized-exact text, or a
content hash. Never reintroduce similarity matching or fuzzy identity.

### 3. Agent reports are claims, never machine evidence

`SelfEvaluation.outcome`, the top-level `claims`, `output_summary`,
`worker_results`, `objective_refinement` and Loop Memory text are Agent
claims/declarations. A read surface names them as claims/reports; it never
displays them as machine evidence. There is no Agent-reported test count:
command observations are the test fact. A claim never verifies anything by
itself; Loop Memory is a declaration, never an instruction or evidence.

Machine evidence is the persisted `EvidencePosture` observation projection —
command status, exit code, `required`, the three-state `entrypointChanged`,
the Git workspace delta and inter-round drift. It records what was observed; it
carries no status, success boolean, acceptance label, findings or file list.

The round gate has exactly two narrow vetoes: `required_command_failed` rejects
a success claim contradicted by a failed required after-phase command, and
`nonterminal_outcome_stop` rejects `partial` or `failed` paired with
`should_continue=false`. The latter checks only the declared outcome/stop
combination; it does not interpret the blocker text, agent reports, criteria,
workspace changes or scores. Both checks return a retry and neither derives a
machine success verdict or automatically terminates the loop. `completed` is
the Agent's success stop that passed the gate, never a machine verification
verdict. A configured provider always records its outcome, including
`unavailable`, `timeout`, `error` and `aborted`; never filter a failed
observation out. Operator assistance is Agent-requested, operator-provided
guidance: it is not evidence, not a veto, not a permission and not a second
cognitive source.

### 4. The submission handle is a derived projection

`submissionHandle` is never persisted and never enters a prompt, receipt, state
file or transaction. Compare it exactly with the held snapshot before
payload validation, queueing or lease renewal, and re-check it inside the queue.
A stale handle has zero side effects. `transactionId` derives from `promptHash`,
so embedding the handle in a prompt would be circular. The handle is not a
security token: the session lease plus exact comparison remain the authority.
Responses and transaction recovery stay idempotent; an old handle never
re-submits a committed round. `loopforge_dream` and `loopforge_checkpoint`
share the handle: a stale dream returns `submission_handle_mismatch` and never
re-delivers a prompt or applies its patch. A held prompt whose round already
committed (a crash between the Vault commit and the session save) is stale too:
a dream, a held recompile or a recovery from it is refused with
`round_already_committed`, because re-keying it would bypass the replay check;
`loopforge_resume` reconciles the commit.

### 5. Recovery and checkpoints are not history or progress

Recovery is a first-class action, not an evaluation: it fabricates no evaluation
and bypasses ordinary verification of the abandoned work. A checkpoint is
recovery material; its authority is the `CheckpointRef` inside the transaction
snapshot, never a manifest alone. LoopForge never chooses a recovery target or
changes the workspace on its own: only a committed Agent recovery directive
executes a restore. A restore is not round progress and never satisfies a
redo-time verification check. A rollback directive is never overwritten by its
redo. Dreams are not progress either: they live in the held snapshot, and a
recovery abandons them (the directive commits `dreams: []` and reports
`discardedDreams`).

### 6. Operator criterion bindings are declaration metadata

The Operator declares immutable `criterion_bindings` once at loop start: each
binds one success criterion to configured, enabled, after-capable command ids.
The runtime validates structure and references and renders each binding beside
its criterion as `verify_with` metadata. It never labels a criterion, freezes
command hashes, evaluates bindings per round, rejects/terminates/blocks a round
or derives a stop reason from them. Strictness comes only from the command's
own `required: true` flag, which the round gate reads as machine evidence; a
bound-but-not-required failure is a recorded fact. An unbound criterion stays
an Agent claim.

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
authority: governance text and provenance, criterion claim rows, recent
evidence, recovery lineage, invocation facts, capability facts, finding
history (the committed governance rejection events, never the held retry's
in-flight findings) and the current round's answered Operator Assistance with
the full question/response bodies and their provenance. The prompt carries a
state-hash-bound `#operator-assistance` reference when the state file exists;
with the file disabled it inlines the bodies. It never carries the Loop Memory
body, field semantics, round instructions or rule prose. Loop Memory is the
only cognition channel. The tool schema carries field meaning (see §8).

Machine Evidence is the previous committed round's persisted `EvidencePosture`.
It is protected, declares no normative ids and is never re-derived by a read
surface. L2 renders a compact previous-round block; L1 renders a one-line
delta; L0 renders none. A clean retry may add the rejected attempt's transient,
clearly `not committed` posture; it describes that attempt, not the workspace.
The L2 block and the state file also state the last committed round whose
posture observed a workspace change (`last observed workspace change: R<n>`);
an `unknown` round never counts. It is a fact, never a stall verdict.

Context boundary and density: `fresh_invocation` ⇒ L2, `same_invocation` ⇒ L1,
`same_round_retry` ⇒ L0. The boundary decides density; density never decides the
boundary. Every continuing round states the Agent's `next_context`:
`"same_invocation"` continues the current invocation
(`same_invocation / agent_continuation`); `"fresh_invocation"` starts the next
round clean (`fresh_invocation / agent_requested`). A stopping round omits it.
The first round, a committed recovery redo, the third attempt and later
rejections, and a host-declared lost invocation are fresh regardless of the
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
by explicit preference or direct handoff. Shelved entries remain available by
ID. It never feeds a gate. Each entry names the last text revision round as
`(rN)`. `loopforge_dream` rewrites it inside the held round against the
committed record: no round, attempt, evidence, command or workspace change; the
held prompt is recompiled and a new handle returned. Dreams commit with the
round, survive a retry and a recompile, and are discarded by a recovery. When
the host declares the in-context invocation lost (`invocationLost`), LoopForge
recompiles the SAME round and attempt as `fresh_invocation /
invocation_recovery` at L2; it is not a new round, attempt, recovery or
restore. LoopForge never reads or writes host memory; loop continuity never
depends on it.

The current user instruction and an operator answer are invocation input, not
loop identity: they project into one prompt/artifact and never rewrite
`session.task`, `OperatorAcceptance`, criteria, hard constraints or goalId. The
working objective text may evolve only through a committed
`objective_refinement`; changing Operator Acceptance requires a new loop. The
one prose source is `src/round-guidance.ts`; the skill keeps definitions and
pointers, never a second copy of the executable rules.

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
a pass, and never changes a context boundary or prompt density. The posture's
`entrypointChanged` is `true`/`false`/`null`: `null` means the command has no
resolvable entrypoint, or neither the round-start baseline nor the Git boundary
could observe it. An entrypoint deleted during the round is a change (`true`),
never a missing entrypoint. It is a fact, never a gate, and an observed change
never rejects a round. A commit alone adds no change when content is unchanged.

### 10. Persistence boundaries

State writes are atomic and protected by owned locks. MCP mutations are
serialized per session and fenced by renewable cross-process leases. History is
published as content-addressed immutable segments through one directory
document; the process segment cache is discardable and never a fact source
(v4.1.7). A stopped
or stalled session holds no lease, in the store or in memory; a stop or a
recovery from a stalled session re-claims it first, as resume does, and every
other write on it points back to `loopforge_resume`. An operator-assistance
pause also holds no lease while it waits; resume reports the pending request,
respond re-claims the lease, and stop ends the wait. The assistance request and
response are flat Vault entries (one round-document event each), never round
documents, session state or a second ledger. Derived state is separate from
committed rounds and from the session document. Schema versions are boundaries:
older documents are reported, never silently migrated or dropped. An invalid
policy is never merged over the defaults.

### 11. Evidence posture is an observation projection

`EvidencePosture` is derived ONCE by the coordinator from one round's raw
facts, persisted inside that round's result, and read by every surface. It is
not a second factual source and must never be re-derived by a read surface. It
is a pure observation of that round: command status, exit code, `required`, the
three-state `entrypointChanged`, the workspace delta and inter-round drift. It
carries no status, success boolean, acceptance snapshot, findings or file list;
no consumer treats it as a verdict. Rejected attempts keep a transient posture
only in `RetryContext`; it never enters the Vault or Loop Memory.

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
