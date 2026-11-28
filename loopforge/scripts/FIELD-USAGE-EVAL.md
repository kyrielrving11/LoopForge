# Field-usage evaluation (manual protocol)

This protocol targets LoopForge 4.1.2. Every evaluation carries `memory_patch`
(`{}` is a valid no-op); every continuing evaluation also carries `next_context`.

This is the behavior-validity protocol for prompt density, Loop Memory, and the
field-decision channel. It is deliberately separate from `npm test`: unit tests
prove the mechanism, while runs with a real host and agent show whether the
agent reports the right event at the right time and avoids fabricated detail.

Do not replace this with simulated payloads when reporting results. Report the
unit-test result and the real-run result separately.

## What to compare

Run the same sample tasks against the pre-change build (4.1.1) and the
post-change build (4.1.2), with the same agent/model/harness and the same task
text. Keep at least three runs per build when the task is stochastic.

## Prompt-level sequence

For every run, record per round:

- `contextMode` and `contextReason`, with the prompt's strategy label;
- machine motion (Git changed files / HEAD) and after-phase command results;
- whether the committed evaluation satisfied the required `memory_patch`
  contract, using `{}` for a checked round with no durable change, and whether
  any entry it targeted was new, corrected, or removed;
- whether the next prompt rendered the full Loop Memory (all ids and text) and
  used the state pointer only for unchanged governance text;
- whether an Operator-bound criterion reached a machine status (`verified` /
  `insufficient` / `contradicted`) and whether a success stop with unverified
  bindings was labelled `incomplete`;
- whether the Agent's `next_context` decision produced `fresh_invocation` /
  `agent_requested` on the next round;
- whether the overall working objective genuinely evolved and was reported as
  `objective_refinement` (event-driven, never a per-round requirement);
- whether a files mismatch (the full receipt's `files_reconciliation:
  mismatch`, surfaced as an `evidence_integrity` finding) produced a concrete
  fix action in the next prompt and disappeared after a corrected report.

Choose sample tasks that naturally contain these evidence opportunities. Do
not tell the agent which field to use, when to use it, or how many rounds to
take. The evaluator labels the opportunities before the run and judges the
agent's choices afterward.

| Opportunity | Expected field | How the evaluator checks it |
| --- | --- | --- |
| A new limit is discovered | `discovered_constraints` | The submitted text is in the expected list and appears in the next round's active constraints |
| A durable plan or decision context appears | `memory_patch.upsert` | The entry's id and text appear in the next prompt's Loop Memory and via replay/explain |
| An earlier memory entry is wrong or obsolete | `memory_patch.upsert` on the same id | The prompt shows the corrected text at the same position |
| A memory entry is no longer needed | `memory_patch.remove` | The id is absent from the next prompt; a re-add appends at the end |
| The Agent judges a clean next conversation worthwhile | `next_context: "fresh_invocation"` | The next prompt reports fresh context with `agent_requested`; Loop Memory and governance are still present |
| A worker result returns | `worker_results` | The report is stored; its `discoveredConstraints` does **not** enter the active set |
| The overall objective genuinely evolves | `objective_refinement` | The text becomes the working objective on the next prompt/goalId; criteria and hard constraints still come from operator acceptance |
| A criterion is claimed met | `execution_report.claims` with a `cr-` id | The claim cites a real `cr-` id from the prompt; unknown references are dropped with a diagnostic; machine status comes only from Operator bindings |
| Files changed | `execution_report.files_changed` | The full receipt's (`loopforge_status` → `last_submission`) `files_reconciliation` reports match/mismatch/unknown/not_applicable with reported/observed sets |
| A round is blocked | `outcome`, `blocker` | The Agent declares `outcome=blocked` with `should_continue=false` and a non-empty blocker; the blocker is retained |
| No event in this round | `memory_patch: {}`; if continuing, an Agent-chosen `next_context` | No durable memory change or unsupported optional claim is fabricated; a continuing round still has a valid context decision |

Control rounds: include at least one round per task where no labeled event
occurs. The required no-op memory patch is not an invented memory entry. A
continuing control round still requires `next_context`, whose choice is judged
from the work and the Agent's stated reasoning. Invented discoveries, memory
changes or unsupported context changes fail the run. Removed fields (`round_contract`, `wrong_assumptions`,
`open_questions`, `subtask_boundary`, `retroactiveClaims`, sub-goal fields) are
unknown fields: an attempt to use one is dropped with a diagnostic, and using
one as an opportunity point is a harness error, not a model failure.

Metric basis: required-field compliance is reported separately from field
adoption. For `memory_patch`, report valid submissions and distinguish no-op
from meaningful changes. For continuing rounds, report valid `next_context`
submissions and the chosen mode. `retainedFieldUsage` is the adoption metric for
optional opportunity fields; it counts only rounds whose field accounting is
complete. `attemptedFieldUsage` is a comparison counter, never the usage rate.
Always report `fieldAccountingRounds` and `fieldAccountingIncompleteRounds` with
the counts, and treat an optional field that was attempted but dropped as "not
used". The full receipt's report handling
(saved, truncated, normalized, dropped) shows what happened to each attempt;
the per-round response's receipt summary lists only the non-saved ones.

## Procedure

### Optional real-model runner

The repository includes `scripts/real-field-usage-experiment.ts` as a stateless
payload smoke harness. It initializes the real LoopForge MCP server, obtains
the current `loopforge_next` evaluation schema through `tools/list`, passes
each prompt to `codex exec`, submits only the model's parsed JSON response, and
writes a per-round trace. Run it from `loopforge/` after a build:

```bash
node --experimental-strip-types scripts/real-field-usage-experiment.ts
```

The runner records an unavailable or unparseable model response as an
incomplete run and never manufactures an evaluation. The model receives no
workspace or task-execution tools, and its evaluation-only instruction makes
the absence of task evidence explicit. Treat this as an MCP/schema/serialization
smoke test, not as evidence of autonomous field use, memory quality, or
same-invocation behavior. The live tool schema is supplied to the model so its
field descriptions stay aligned with LoopForge's source of truth.

Because the runner starts a fresh model process for each round, it recompiles a
held non-fresh prompt with `loopforge_resume(loopId, invocationLost: true)`
before giving that prompt to the next model process. This honors the host's
known invocation loss. It cannot measure L1/L0 continuity or whether a real
agent autonomously prepared useful cross-context memory. Use a real host driver
that preserves and discards model conversations according to the returned
context intent for those measurements.

1. Prepare the sample task and constraints. Record the evidence opportunities
   it naturally creates without assigning them to specific rounds or telling
   the agent which fields to submit.
2. Run the agent loop with LoopForge 4.1.1; store each `loopforge_next`
   response's evaluation, context mode/reason, and enforcement result.
3. Run the same task with 4.1.2; store each response plus `guidanceId`,
   `submission_receipt`, and the rendered Loop Memory.
4. For every labeled opportunity, record:
   - reported correctly (field present, structurally valid, content accurate);
   - entered the expected derived state (memory/constraint/checkpoint;
     acceptance status for bound criteria);
   - used by later work (next prompt/state/recovery);
   - fabricated (content not supported by the workspace or the prompt);
   - evidence misreport (a claim presented as verified when it is not).
5. For control rounds, record invalid required fields, meaningful memory
   changes without durable cognition, and any unsupported optional field.
6. Compare the per-opportunity counts between builds. Also record repeated
   forgetting, stale memory ids, and wrong `cr-` references.

## Reporting

Report a table of `task × opportunity` with before/after counts and a short
note per miss. Use `retainedFieldUsage` (with its round coverage) for the
adoption column. Do not summarize field-usage counts as a quality score: the
question is whether the information was correct and used, not how many fields
were filled.

If a run discovers a protocol gap (for example, an event that has no field),
record it as a product finding; do not force the agent to invent a field.
