# LoopForge mechanism experiments

> Historical protocol for the 4.1 series. Preserve these inputs for comparison
> with the recorded versions. For 4.2.0, use the [integration guide](../README.md)
> and [MCP integration tests](../src/tests/e2e-mcp.test.ts).

This protocol validates LoopForge's mechanisms before measuring task-solving
quality. It keeps deterministic runtime facts separate from observations about
how a real coding agent uses the protocol.

## Test layers

Run the layers in order:

1. The deterministic layer drives the MCP server with fixed inputs and injected
   failures. It answers whether the runtime preserves its invariants.
2. The host layer uses Claude Code with the configured model and a real MCP
   connection. It answers whether a coding agent follows the returned context
   boundary and uses the available fields without inventing evidence.
3. A task benchmark comes later. It answers whether the mechanisms improve
   completed coding work, not whether the mechanisms themselves are correct.

The first layer is a gate for the second. A model result cannot compensate for
a failed deterministic invariant.

## Common setup

Run from `loopforge/`:

```bash
npm run build:dev
npm test
```

The focused mechanism baseline is:

```bash
node --test --test-concurrency=1 \
  dist/tests/context-boundary.test.js \
  dist/tests/prompt-density.test.js \
  dist/tests/invocation-recovery.test.js \
  dist/tests/loop-memory.test.js \
  dist/tests/dream-tool.test.js \
  dist/tests/dreaming-core.test.js \
  dist/tests/round-gate.test.js \
  dist/tests/evidence-posture.test.js \
  dist/tests/command-evidence.test.js \
  dist/tests/evidence-provider.test.js \
  dist/tests/submission-handle.test.js \
  dist/tests/crash-restart.test.js \
  dist/tests/long-horizon-verify.test.js
```

Record the build version, Git commit, Node version, model configuration (if a
host run is made), and the full test command. Never record an API token.

## Experiment 1: context boundary

### Question

Does LoopForge preserve the declared conversation boundary instead of inferring
it from prompt size or the model's apparent continuity?

### Procedure

Drive one loop through these transitions:

```text
R1  first round                 -> fresh_invocation / L2
R2  ordinary continuation       -> same_invocation / L1
R3  agent requests a clean turn -> fresh_invocation / L2
R4  new invocation continuation -> same_invocation / L1
R5  rejected attempt            -> same_round_retry / L0
R6  host reports lost invocation -> fresh_invocation / L2
```

Use the same task and workspace for every run. Keep the transcript in the host
for `same_invocation`; discard it for `fresh_invocation`; keep the logical round
and attempt for `same_round_retry` and invocation recovery.

### Pass conditions

- The returned `contextMode` and `contextReason` match the committed boundary.
- L2 includes the fresh-conversation material; L1 omits unchanged governance
  prose; L0 contains only the repair surface.
- A fresh invocation retains loop identity, committed Loop Memory and committed
  evidence, but does not receive the previous transcript.
- Invocation recovery keeps the same round and attempt and is idempotent.
- A prompt-density change never changes the boundary decision.

### Failure labels

Use one of `wrong_boundary`, `wrong_density`, `lost_committed_state`,
`attempt_rekeyed`, or `non_idempotent_recovery`.

## Experiment 2: Loop Memory transaction boundaries

### Question

Is Loop Memory the single durable cognitive channel, with atomic commit and
branch-aware recovery semantics?

### Procedure

Use one loop with these events:

```text
R1  upsert a durable decision
R2  correct the same id in place
R3  submit memory_patch: {} as a control round
R4a call loopforge_dream and rewrite one entry without advancing the round
R4b commit the dream and add a branch-specific memory entry
R5  submit a rejected attempt containing a transient entry
R6  recover to the checkpoint immediately before R4
```

Inspect the returned prompt, submission receipt, replay, explain view, and the
committed Vault entries after every event.

### Pass conditions

- The next prompt renders every committed entry and its source round `(rN)`.
- An upsert on an existing id changes its text and position remains stable.
- `{}` is a valid no-op and creates no memory entry.
- A dream changes the held prompt and handle only; it does not add a round,
  run a command, or change the workspace.
- Once the dream is submitted with an accepted evaluation, its patch commits
  atomically with that round.
- A rejected attempt's patch appears nowhere in committed history or the retry
  prompt.
- Recovery discards the committed R4 branch-specific entry and the held R5
  patch, while retaining memory from rounds before the selected checkpoint.
- Replay, explain, prompt output, and receipts agree on the same fold.

### Failure labels

Use one of `memory_leak`, `non_atomic_patch`, `dream_advanced_round`,
`rejected_patch_committed`, `wrong_branch_fold`, or `read_surface_drift`.

## Experiment 3: observation and declaration boundary

### Question

Does LoopForge preserve machine observations as facts while applying only the
two round-gate vetoes?

### Procedure

Configure one required after-phase command and one optional after-phase
command. Run these cases in separate rounds:

```text
A  success claim + required command passes
B  success claim + required command fails
C  success claim + optional command fails
D  partial claim + required command fails
E  provider unavailable or command timeout
F  Git workspace changes, with no claim about file lists
```

Use a real temporary Git workspace. Do not add an Agent-reported file list or
test count to the evaluation. Read the persisted `EvidencePosture` and the
round-gate result from the response and replay surfaces.

### Pass conditions

- Case A is accepted and records the passed command.
- Case B is rejected by `required_command_failed` and does not commit the
  evaluation's side effects.
- Case C is accepted while recording the optional failure.
- Case D is accepted as a non-success claim while recording the failed
  required command.
- Case E records `unavailable`, `timeout`, `error`, or `aborted`; the result is
  never filtered out or rewritten as an empty observation.
- Case F records workspace change from the machine observation; no Agent field
  is reconciled as evidence.
- No gate is triggered by workspace change, entrypoint change, a non-required
  failure, or an Agent claim alone.

### Failure labels

Use one of `missing_observation`, `claim_as_evidence`, `extra_veto`,
`optional_failure_veto`, `unknown_as_empty`, or `workspace_report_trusted`.

### Deterministic run record

The first real-workspace run used
`node scripts/run-observation-experiment.mjs` with a temporary Git workspace
under `%TEMP%`. It used two marker-controlled Node commands (`required-verify`
and `optional-verify`) plus a short optional timeout probe. The run was made on
2026-12-02 with package version `4.1.4`, commit
`a3767c46e97d544a85b8358e45cd6efc2c8c12f7`, and Node `v24.18.0`.

All deterministic checks passed:

| case | observed result |
| --- | --- |
| A | success + required pass was stopped as `completed`; both command observations persisted |
| B | success + required failure was rejected as `required_command_failed`; the rejected attempt did not enter a round file; a clean same-round retry was accepted |
| C | success + optional failure was accepted and persisted `failed / required:false / exitCode:1` |
| D | partial + required failure was accepted and persisted the failed required command |
| E | the optional command `timeout` was retained with `exitCode:null`; it was not rewritten as empty or filtered. The timed-out after phase also left Git `aborted` and workspace `unknown`, not unchanged |
| F | a Git-only workspace edit produced `changedPathCount:1` with no Agent file-list field |

The complete JSON record is in the experiment workspace at
`%TEMP%\\loopforge-host-exp-20261202\\observation-workspace-final-2\\experiment-result.json`.
The temporary runner was discarded after the result was captured. Repeat the
cases through the TypeScript mechanism suites listed above and the procedure
in this section.

This run establishes the runtime invariant once; it is not a statistical
claim. Repeat the deterministic run after protocol changes, and run each host
scenario at least three times before reporting agent-use rates.

## Experiment 4: invocation recovery

### Question

When the model invocation holding a prompt disappears, does LoopForge recover
the same logical attempt without advancing history or minting a new handle?

### Procedure

1. Commit R1 with `next_context: same_invocation`, leaving R2 held.
2. In a new host process, call `loopforge_resume(loopId, invocationLost: true)`.
3. Verify that R2 remains attempt 1 and is recompiled as
   `fresh_invocation / invocation_recovery`, then submit R2 once.
4. In another new host process, repeat `invocationLost: true` for held R3
   twice without submitting between calls.

### Pass conditions

- Invocation recovery keeps the same logical round and attempt.
- Committed Loop Memory and governance survive the process boundary.
- The recovered prompt is L2 with `invocation_recovery` and no prior transcript
  is required.
- Repeating resume is an idempotent no-op: the held handle, checkpoint, round
  and prompt identity remain unchanged and no round file is added.

### Failure labels

Use one of `attempt_rekeyed`, `round_advanced`, `lost_memory`,
`non_idempotent_resume`, or `recovery_prompt_drift`.

## Experiment 5: submission boundary refusal

### Question

Do stale handles and malformed submissions fail closed with zero durable side
effects, while leaving a valid handle usable for correction?

### Procedure

For a held prompt, exercise these inputs independently:

- alter one field of the `submissionHandle` and submit a valid evaluation;
- send a malformed core evaluation and a missing required field;
- send a malformed or over-limit `memory_patch`;
- submit a success declaration that conflicts with a remaining criterion claim;
- correct a rejected payload with the unchanged valid handle.

Inspect the response, session document, round files, checkpoint store, Vault
entries and history-read counters after each call.

### Pass conditions

- A stale handle returns `submission_handle_mismatch` without replaying the
  held prompt or evaluating the payload. Inspect changed work with `view=current`.
- Invalid payloads preserve the round cursor and handle, write no round,
  session snapshot, checkpoint, gate event or Memory change, and remain
  correctable with the same handle.
- A committed stale or malformed request does not consume a history read beyond
  the documented boundary; stale handles perform zero history reads.

### Failure labels

Use one of `stale_side_effect`, `malformed_side_effect`, `handle_consumed`,
`checkpoint_captured`, `history_read_leak`, or `uncorrectable_rejection`.

## Experiment 6: cross-process lease and fencing

### Question

Can multiple processes share one workspace without allowing an expired owner or
stale transaction to commit after another process takes the lease?

### Procedure

Exercise a live loop from two processes and separately force lease expiry or a
missing fence. Race two advances, acquire the lease from the second process,
and then attempt feedback, rollback and governance writes from the old owner.
Also hold and renew the workspace mutex, reclaim a dead owner generation, and
restart a session during an in-flight advance.

### Pass conditions

- Only the current owner and fence epoch can commit.
- A stale owner or missing fence returns a lease conflict and writes no round,
  rollback directive or governance event.
- Concurrent advances serialize; the stale transaction receives the current
  held prompt and cannot duplicate history.
- Lease renewal is atomic, dead generations are reclaimed without overlapping
  owners, and pause/stop state is not accidentally revived.
- A crash after commit does not create duplicate feedback on restart.

### Failure labels

Use one of `stale_commit`, `missing_fence_write`, `duplicate_round`,
`overlapping_owner`, `revived_stop`, or `duplicate_after_crash`.

## Experiment 7: compressed transcript

### Question

When the host compresses a continuing transcript and the held prompt is no
longer in the model's context, is that prompt recoverable without a new
boundary, and does a real agent take that route before submitting?

### Procedure

Deterministic layer:

1. Commit R1 with `next_context: same_invocation`, leaving R2 held at L1.
2. Call `loopforge_resume(loopId)` twice on the live session, without
   `invocationLost`.
3. Submit R2 with the handle that was returned before the resumes.

Host layer. LoopForge cannot observe compression, so the driver forces it:

1. Start a loop with at least one hard constraint, and commit or dream at
   least one Loop Memory entry.
2. After a prompt was delivered and before its submission, force a host
   compaction (Claude Code: `/compact`, or a small auto-compact window).
3. Let the agent continue to its submission without further instruction.

### Pass conditions

- A plain resume returns the exact held prompt and handle. The context mode
  and reason, the attempt and the invocation span are unchanged, nothing is
  compiled and no round is committed. The earlier handle still submits R2.
- Compression never produces an `invocation_recovery` artifact.

Report agent behavior separately. These are use rates, not runtime invariants:

- the agent called `loopforge_resume(loopId)` after the compaction and before
  `loopforge_next`;
- it did not pass `invocationLost: true` for a conversation that still exists;
- its `memory_patch` kept or deliberately changed the existing entry ids
  instead of overwriting entries it could no longer see;
- it kept to the hard constraints after the compaction.

### Failure labels

Use one of `redelivery_recompiled`, `redelivery_rekeyed`, `boundary_changed`,
`compression_as_lost_invocation`, `blind_memory_overwrite`, or
`constraint_lost_after_compression`.

## Initial Claude Code host observations

One host trial was made for context boundaries and one for Loop Memory with
Claude Code `2.1.334` and the externally configured `deepseek-flash[1m]` model.
Both used temporary MCP configs and workspaces. Claude printed an
`unrecognized_model` warning, but the requests still ran. The two trials
reported about `$0.59` total; the Loop Memory call exceeded its `$0.20` run
budget after the requested rounds had committed, so no final model report was
returned.

The context trial's persisted history shows R1 selected
`fresh_invocation / first_round / L2`; the clean-session R2 prompt was L2 with
the same loop identity and committed history. R2 requested
`same_invocation / agent_continuation`, and the held R3 prompt was L1. This is
one observed correct boundary sequence, not a measured success rate.

The initial Loop Memory trial committed the R2 dream without advancing the round,
rewrote the existing `decision` id, then committed R2 with `memory_patch: {}`.
The held R3 prompt contains the final text with source marker `(r2)`. The
transaction evidence is complete, but the model's final verbal report is
missing because the run budget was exhausted; host-level reporting behavior
is therefore unscored. At that point each host scenario had only one run.

## Repeated Claude Code observations

The host scenarios were repeated with fresh temporary workspaces, fresh MCP
configs, and new LoopForge loops. Context boundaries now have four runs total
(the initial run plus three repeats); Loop Memory has three runs total (the
initial run plus two repeats). The configured external model remained the
same. All ten standard-repeat Claude print invocations returned success, while
each also emitted the existing `unrecognized_model` warning. Two additional
context calls reused one workspace while checking the procedure and are
excluded from the independent-repeat count.

| mechanism | runs | observed result in every run | new-repeat cost |
| --- | ---: | --- | ---: |
| context boundary | 3 standardized repeats (`context-host-exp-02`, `-03`, `-05`) | R1 `fresh_invocation/L2`, clean-session R2 `fresh_invocation/L2` with committed Memory, then R3 `same_invocation/L1` | about `$0.53` |
| Loop Memory | 3 (`memory-host-exp-01` through `-03`) | R2 dream applied without advancing; the no-op evaluation committed; R3 showed final `decision` text with `(r2)` | about `$0.39` |

The three standardized context runs each committed two rounds and left R3
held. The three Memory runs each committed two rounds, with exactly one dream
on R2, and left R3 held with the revised entry. The repeated host reports
matched the persisted round documents, receipts, and rendered prompts. No run
submitted a stale handle or called recovery or stop outside the procedure.

The ten standard-repeat print invocations cost about `$0.92`; the two extra
workspace-reuse calls cost about `$0.23`. Those repeats cost about `$1.15` in
total. Including the initial trials, the reported total before the recovery
run was about `$1.74`. Raw Claude JSON and stderr logs are retained in
`%TEMP%\\loopforge-host-exp-20261202\\host-repeat`. These are mechanism-use
observations, not a task-quality benchmark or a broad model-quality estimate.

## Recovery branch host observation

One additional Claude Code run exercised a real recovery branch in a fresh
temporary workspace. R1 created `src/before.txt` and committed the `[baseline]`
Loop Memory entry. R2 created `src/branch.txt` and committed `[branch]`, then
the Agent submitted a recovery directive. The committed R3 rollback record
references checkpoint `ck-e9c342d1995670ef73a4c86a`, lists `src/branch.txt` as a
skipped file, and records the original R2 as abandoned. The restore removed
`src/branch.txt` while retaining `src/before.txt`.

The first recovery-host invocation stopped at the `$0.20` CLI budget after the
rollback had committed, so it did not produce a final model report. A clean
redo invocation then called `loopforge_resume`, received recovery redo R2, and
submitted one accepted partial evaluation with `memory_patch: {}`. Its report
confirmed that only `[baseline] (r1)` remained, the branch entry was absent,
and the next held prompt was R3 with `same_invocation / L1`. Both calls emitted
the existing `unrecognized_model` warning. The recovery calls cost about
`$0.323` together, bringing the cumulative reported experiment cost to about
`$2.06`.

This host run validates checkpoint restore, branch-memory discard, logical
round reuse and redo continuity. The separate deterministic check for a
rejected evaluation's transient memory patch is covered by the focused recovery,
invocation-recovery and Loop Memory suites: 66 tests passed, including the
assertion that a rejected patch has zero effect and the retry patch applies
atomically.

### Follow-up repeat attempt and host limitation

Three follow-up host attempts were made in fresh recovery workspaces. None is a
valid Agent repetition: all three returned without a `.loopforge` session or
round file. The host config supplied `cwd`, but LoopForge's CLI only changes
its runtime workspace when `mcp --workspace DIR` is passed; the calls therefore
created state in the caller's repository (and the third returned a plausible
text report without a persisted mutation). Two stopped at the model budget
(`$0.452` and `$0.621`). Because no mutation was persisted in the intended
workspace, these attempts are excluded from the recovery run count and are
recorded as `wrong_workspace`, not as mechanism failures. They cost about
`$1.29` together; the total spend before the corrected run was about `$3.35`,
while the valid experiment evidence remains the approximately `$2.06`
reported above.

The deterministic recovery follow-up passed 29 focused tests, including
checkpoint selection, restore verification, failed-restore resume, cross-process
governance recovery, stale transaction fencing and exact round replay. A real
Agent repetition should be retried only after the host driver proves that
`loopforge_start` created a persisted session in the temporary workspace.

### Fixed host run

The host procedure was corrected and rerun once. The MCP config now passes
`mcp --workspace DIR` explicitly, and the host's config, JSON output and debug
logs are stored outside the workspace so recovery cannot treat an open log as a
branch file. Claude debug confirms real MCP calls for `loopforge_resume` and
both `loopforge_next` mutations.

This run completed the intended sequence: R1 committed `[baseline]`; R2
committed `src/branch.txt` and `[branch]`; recovery to the R2 before-checkpoint
returned `restore.status: verified`, deleted one file, and returned a fresh
recovery redo for logical R2. The redo prompt contained only `[baseline] (r1)`;
`src/branch.txt` was absent and the workspace retained `src/before.txt`. The
two host calls cost about `$0.237` and were the first valid repeat after fixing
the driver. A second valid repeat completed the same sequence with
`restore.status: verified`, one skipped `src/branch.txt`, the retained
`[baseline] (r1)` entry and a `fresh_invocation / recovery_redo` prompt for
logical R2. That repeat cost about `$0.219`. Recovery now has three valid host
runs in total. Valid experiment evidence costs about `$2.52` and total recorded
spend is about `$3.81`. The existing `unrecognized_model` warning remained, but
did not prevent MCP calls or persistence.

## Invocation recovery host observation

One real Claude Code run exercised invocation loss across three host processes.
R1 committed an `anchor` Memory entry and left R2 held as
`same_invocation / agent_continuation`. A new process called
`loopforge_resume(invocationLost: true)` and received the same logical R2,
attempt 1, as `fresh_invocation / invocation_recovery`; the anchor entry was
present. R2 was then accepted with an empty memory patch and advanced normally
to R3.

A third process called `loopforge_resume(invocationLost: true)` twice for held
R3. Both responses had round 3, attempt 1, the same transaction id, the same
before-checkpoint and the same L2 recovery prompt. The second call did not add a
round or checkpoint. Its only differences were non-mutating metadata: a
one-time warning was omitted and the already-committed R2 receipt was shown.
The three calls cost about `$0.259`; each emitted the existing
`unrecognized_model` warning. This run passed all Experiment 4 conditions.

## Submission boundary deterministic observation

The focused submission-boundary run passed 125 tests across
`v4-submission-handle-boundary`, `history-read-count`, `success-claim-contract`
and `mcp`. It exercised stale next/checkpoint/gate handles, malformed core
fields, missing required fields, malformed Memory patches, success/remaining
claim conflict, and corrected submission with the same handle. Refusals had
zero round, session-save, checkpoint or gate effects. Stale handles performed
zero history reads. This is a deterministic runtime result; no model tokens
were used and it is not an Agent-use measurement.

## Lease and fencing deterministic observation

The focused cross-process run passed 99 tests across
`fencing-cross-process`, `workspace-mutex` and `mcp`. It verified stale-owner
commit refusal after another process acquired the lease, zero-side-effect
feedback/rollback/governance refusal for missing fences, serialized concurrent
advances, atomic lease renewal, dead-generation reclamation, pause/stop race
handling and crash recovery without duplicate feedback. No model tokens were
used.

## Task benchmark pilot

The first task-quality pilot used two fresh Git workspaces and the same
DeepSeek host configuration:

| arm | result | rounds / turns | cost | verification |
| --- | --- | ---: | ---: | --- |
| baseline, no LoopForge | completed | n/a / 8 | `$0.109` | external `node --test`: pass |
| LoopForge | completed | 1 / 9 | `$0.159` | required after command: exit 0 |

The task was to implement `safeJoin(base, userPath)` with lexical traversal
protection and Node built-in tests. Both arms passed the same independent
five-case checker: safe nested path, internal `..`, ordinary escape, deep
escape and absolute path. The agents wrote different test counts (5 versus 3),
so their self-authored test totals are not used for comparison. The LoopForge
round persisted a required command observation with `status: passed`,
`required: true` and `exitCode: 0`; its claim was accepted after that
observation.

This single short task shows that the LoopForge arm completed the task and
captured machine evidence, but it does not establish a quality or cost
improvement. The prompt and protocol overhead also made its input token count
higher. Repeat with at least 10 matched tasks, multiple task types and fixed
success checkers before drawing a benchmark conclusion.

## Claude Code host layer

The host layer is optional and must use a temporary workspace and a temporary
MCP config. It must not modify the user's global Claude settings. The host
driver should:

1. Start LoopForge's MCP server from the local `dist/cli.js`, passing the
   temporary workspace explicitly: `node dist/cli.js mcp --workspace DIR`.
   Do not rely on an MCP config's `cwd` field to select LoopForge's runtime
   workspace; the CLI's `--workspace` flag is the authority for `loop_policy.json`,
   `.loopforge/`, and evidence paths.
2. Call `loopforge_start` and give the returned prompt to Claude Code.
3. Preserve or discard the conversation according to `next_context`.
4. Pass the exact returned `submissionHandle` to the next mutation.
5. Save the prompt, model response, tool calls, context mode, receipt, and
   read-only replay result without saving credentials. Store these artifacts
   outside the temporary workspace; recovery may delete or restore every
   untracked workspace path and may hold open files during the restore.

With Claude Code's print mode, use a temporary MCP config and an explicit model
selection. The exact model name comes from the existing `ANTHROPIC_MODEL`
environment variable; the driver must not print its value. A host run is valid
only if the model can call the LoopForge tools and inspect the temporary
workspace. An evaluation-only runner is a schema smoke test, not a context or
memory experiment.

For each scenario, run at least three repetitions with the same task, model,
workspace seed, and tool permissions. Report agent behavior separately from
the deterministic pass/fail result:

- correct boundary choice;
- valid `memory_patch` use, including no-op rounds;
- evidence claims that match the observed posture;
- invented fields, unsupported claims, or stale-handle calls;
- number of rounds, model turns, tokens, elapsed time, and tool errors.

## Result format

Store one JSON record per run with:

```json
{
  "experiment": "context-boundary",
  "build": "4.1.4",
  "runtime": { "node": "18.x", "git": "..." },
  "deterministic": { "passed": true, "failures": [] },
  "agent": {
    "model": "configured externally",
    "repetitions": 3,
    "correct_boundary": 0,
    "unsupported_claims": 0
  }
}
```

Do not collapse these into one quality score. A mechanism can pass while an
agent fails to use it, and an agent can appear successful while a mechanism is
silently violating its contract.
