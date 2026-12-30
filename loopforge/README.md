# LoopForge

LoopForge is durable round infrastructure for coding agents. It records which
rounds were committed, keeps machine observations with those records, and
prepares each next prompt from committed state. The external agent retains
control of task interpretation, planning, workspace changes, and recovery
choices.

The package runs as an MCP server or as a TypeScript library. It requires
Node.js 18 or newer and has zero runtime dependencies. The version in
`package.json` is the package version source.

For the product rationale and responsibility boundary, see the
[project README](https://github.com/kyrielrving11/LoopForge/blob/main/README.md) or [Chinese overview](https://github.com/kyrielrving11/LoopForge/blob/main/README.zh-CN.md).

## Install and connect

Use the same core build for setup, diagnosis and the MCP server. In a
[source checkout](https://github.com/kyrielrving11/LoopForge) run `npm ci` and
`npm run build` from the `loopforge/` package directory. The examples below
use PowerShell and an existing project. Run diagnostics in that project.

```powershell
$Core = (Resolve-Path ./dist/cli.js).Path
node $Core --version
Set-Location 'C:\work\my-project'
$Project = (Get-Location).Path
node $Core init --client claude --workspace $Project
node $Core doctor --json
```

Choose one owner for this workspace's LoopForge connection.

| Owner | Connection |
| --- | --- |
| [Claude Code adapter](https://github.com/kyrielrving11/LoopForgeAdapter#quick-start-from-source) | Pass `--loopforge-cli "$Core" --workspace "$Project"` to the adapter. Skip the manual MCP registration printed by init. |
| Direct Claude client | `claude mcp add loopforge -- node "$Core" mcp --workspace "$Project"` |
| Direct Codex client | Use `init --client codex` above and `codex mcp add loopforge -- node "$Core" mcp --workspace "$Project"`. |
| Other stdio client | Run `node` with the absolute CLI file, `mcp`, `--workspace` and the project directory as separate arguments. |

`init` prints the registration command or JSON configuration for this build
and the selected workspace. Registration is a separate step. In later examples,
substitute `node $Core` for `loopforge` unless the matching CLI is already on PATH.

### CLI commands

```text
loopforge mcp [--workspace DIR]
loopforge init --client claude|codex|generic [--target DIR] [--workspace DIR] [--force]
loopforge doctor [--json] [--repeat-command NAME]
loopforge recovery export --loop ID --transaction ID --output DIR [--json]
loopforge inspect LOOP_ID [--round N] [--prompt] [--json]
loopforge explain LOOP_ID [--round N] [--json]
    [--transaction-id ID] [--checkpoint-id ID] [--memory-id ID] [--command-id ID] [--file-path PATH]
```

`mcp` serves JSON-RPC over stdio. By default, `doctor`
checks local readiness and configured evidence capabilities without running
evidence commands. `inspect` reads stored state, and `explain` shows why a
committed round received its disposition.

For a command named `verify`, run `loopforge doctor --repeat-command verify --json`
only if it is safe to execute twice in the current workspace. This diagnostic
compares exit status, full stdout and stderr hashes, and Git workspace
boundaries before, between and after the two runs. It skips the second run
if the first returned no exit code. Failures, differences or unknown coverage
give a nonzero diagnostic exit. The results cannot rule out external side
effects and never enter loop history or the round gate.

An interrupted verification may run again. `LOOPFORGE_VERIFICATION_KEY`
stays stable for the same loop, branch, round, attempt, phase and command
configuration. Use it to isolate temporary files. A diagnostic pair shares
its own key. LoopForge always collects a new observation.

### Where files go

| Option | Default location of the installed skill |
| --- | --- |
| `--client claude` | `~/.claude/skills/forge/` |
| `--client codex` | `~/.codex/skills/forge/` |
| `--client generic` | `.loopforge/skills/forge/` under the selected workspace |
| Explicit `--target DIR` | `DIR/forge/` for any client |

`--workspace` sets the project for `init` and `mcp`. Its default is the current
directory. Home-directory installs and an explicit `--target` stay independent.
Run `doctor`, `inspect`, `explain` and `recovery export` from the
project directory. Plain `init` preserves an existing skill and reports
`Stale:` if packaged files differ. `doctor` checks the generic skill in this
workspace. Back up local edits before using `init --force` to replace the
entire installed Forge directory. Even with `--force`, an existing
`loop_policy.json` is preserved. Compare older policies to the
[4.2.0 template](https://github.com/kyrielrving11/LoopForge/blob/main/loopforge/loop_policy.json).

## MCP workflow

| MCP tools | Availability |
| --- | --- |
| `loopforge_status`, `loopforge_next`, `loopforge_dream`, `loopforge_checkpoint` | Standalone and supervised work |
| `loopforge_operator_assist` | Standalone or a supervised session with an answer channel |
| `loopforge_start`, `loopforge_pause`, `loopforge_resume`, `loopforge_stop` | Standalone clients or the supervisor itself |

For direct MCP, use `loopforge_status(view="all")` to locate an existing loop.
Resume it by durable `loopId` or use `loopforge_start` for a new objective.
A standalone client pauses or stops by live `sessionId`. A manual stop
cancels the loop. To interrupt and resume later, use `loopforge_pause`.
With a controlled supervisor, start from the supplied prompt. The host binds
the loop, work version and pending question. Omit those identities in hosted
calls. Hosted `loopforge_status({})` opens the current work index.

For standalone MCP, add `loopId` to loop-specific reads. `all` and `help`
need no ID. With an ID and no view the default is `session`. Supply the
latest `submissionHandle` to next, dream, checkpoint and operator assistance,
and add `requestId` to an answer.
Supply exactly one evaluation or recovery for a submission. An instruction
alone updates the held work. A `submission_handle_mismatch` refuses the
write without replaying the prompt or an earlier submission receipt.

| Situation | Action |
| --- | --- |
| Missing standalone handle | Read `loopforge_status(loopId, view="handle")`. |
| Compressed conversation | Continue in place. Use `view="current"` if orientation is missing. |
| Stale handle | Read current work for changed inputs before deciding whether the intended write still applies. |
| No live session | The lifecycle owner resumes by durable loop ID. Only declare `invocationLost` if the original conversation is gone. |
| Missing reply after submission | Read `view="session"` and compare `last_submission` to the attempted round. Check `history` before repeating work. |

An opening declares the context strategy. A `Held update` header identifies
an in-place edit. It can retain L2 density metadata from the opening without
repeating the opening instructions, initial task or previous report.
If the conversation disappears after an update, `invocationLost: true`
rebuilds the opening for a fresh conversation in the same round and attempt. A new relay
supplied on that call is included once. An unchanged, complete opening
can be delivered again with its existing handle.
`fresh_invocation` is clean context: the host starts a new model conversation,
so the previous model transcript, tool outputs and uncommitted reasoning are
not carried. It is not a host-runtime restart requirement and not a workspace
reset: the same `loopId`, logical session and current modified workspace
continue, and a host process that stays alive may keep the MCP connection and
tool processes warm and the installed skill files available. LoopForge does not
manage provider prompt/KV caches or implicit Agent habits; continuity that must
survive belongs in the prompt's committed projection, and host-side state
outside it is explicit host configuration, not a LoopForge fact.
Every continuing round states `next_context`: `"same_invocation"` continues the
current conversation, `"fresh_invocation"` starts the next one clean
(`fresh_invocation` / `agent_requested`); a stopping round omits it. The first
round, a committed recovery redo and invocation recovery use fresh context.
Ordinary rejections never force a conversation reset.
`same_round_retry` (in-context repair) continues the original invocation with
the failure lessons injected. If that invocation is gone, the lifecycle owner calls
`loopforge_resume` with `invocationLost: true`: LoopForge recompiles the SAME
round and attempt as `fresh_invocation` / `invocation_recovery` at L2, with
any rejection guidance, selected Loop Memory and a task lookup route. On a confirmed
compaction the host requests a single private read. LoopForge checks the
execution owner, live version, branch and saved snapshot. Ordinary work gets
one line with the round and an optional lookup. Additional cautions identify
constraints, changes, retry or restore conditions, answers, saved edits and
review marks when present. The model can continue without a status call.
Task text, summaries, memory and evidence stay available by explicit read.
A concurrent revision blocks a stale reply. The context
boundary decides density (L2 / L1 / L0); density never decides the boundary.
The host routes by `contextMode` and `contextReason`. Only recovery restores a
checkpoint. After a rollback, `current` with `select="details"` and `inputs` distinguish earlier
branch material (`priorBranch`, `requiresRevalidation`) from live input.
Keep limits in force and check external permissions and prior effects before
acting. The same numeric round on the restored branch gets no abandoned
opening or one-round display.

### Host invocation contract

A clean context is a model-conversation boundary, not a host restart. The host
may keep its MCP connection, tool processes, installed skill files and modified
workspace warm across invocations; it must start a clean model conversation and
must not carry the previous transcript, tool logs or uncommitted reasoning into
it. A warm runtime is not model memory: the new conversation knows only what
the prompt and the host's stable environment provide. LoopForge does not manage
provider prompt/KV caches or infer Agent habits; only committed facts and the
bounded projections LoopForge returns are guaranteed. Anything else that must
survive belongs to explicit host configuration.

### Stable environment vs per-round payload

Use the MCP instructions, live tool schemas and installed skill as the stable
environment. The host verifies each work version privately. Refresh the tool
catalog on changes to the package, policy or private `guidanceId`. A reused
external MCP service can keep mutable state, including REPL values. If later
work relies on a clean service, isolate or reset it explicitly and verify the
result. A cache miss must never change round governance.

`loopforge_next` and `loopforge_resume` accept an optional
`currentUserInstruction`. The runtime retains the exact text in the receiving
round as an unverified relay. Read the original in `view="inputs"`. Display
text in the prompt and `work.instruction` in focus and details reads can omit
outer whitespace.
A matching task is displayed once. Each explicit
relay is an independent event. Omit the parameter for ordinary redelivery.
The initial task and acceptance remain immutable.

To act on new information before judging the work, send `currentUserInstruction`
alone to `loopforge_next` and review the refreshed prompt. Keep it outside
`evaluation`. Hosted calls combining it with `complete` or `blocked` are
refused before submission because the old conversation cannot receive the
stop receipt. Standalone callers that submit work with a relay must check
`incoming.status` separately. A committed stop leaves the relay `not_received`.

### Received inputs and current work in 4.2.0

Only a trusted local application may call `SessionManager.receiveInput(handle,
input)` with a verified `TrustedInput`. Use an issuer, message ID and revision
in `sourceKey`, a request ID, original text and an explicit relation. Part
ranges are sorted, non-overlapping UTF-16 offsets with an exclusive end.
The application must supply text authorized for retention in the local Vault.
The MCP client cannot declare a trusted source. No transcript or external
file is automatically imported.

The first work prompt includes the initial task. Every prompt carries hard
constraints and a task lookup. Read the task and applicable requirements
before claiming completion. Routine prompts leave prior machine observations
in the read views. A rejected attempt still names the findings to address.
Coverage records distinguish inline ids (`rendered`) from those available
through the task route (`onDemand`). Neither is proof of understanding.

Earlier whole requests are counted and linked to the input directory.
A resolved supplement in focus or new arrivals links to the exact original.
Use `view="inputs"`, `select="read"` and `refs=[supplementOf]` from the
focus view. Check the returned positions for later edits or withdrawals.
Earlier whole messages stay on demand. Explicit focus still brings a request
forward. Named parts and surviving spans preserve their scope.

A resolved withdrawal keeps its target and affected positions visible.
The notice stays in full throughout its arrival round. Later prompts can
replace a plain notice with a shorter `view=inputs select=read refs=[…]`
link to its original. Notices with named parts or a focus selection, prior
branch notices and unresolved relations keep their text.

Arrival order never cancels a request. A trusted application
can include `focusRequestIds` in an input to select known requests from the
same issuer, including the incoming request. Omit the field to leave selection
alone or send `[]` to clear it for that issuer. A selection lasts only while
at least one of its original parts survives on the current branch. Unresolved
inputs cannot change focus. This affects presentation only.

To pin a follow-up read, start with `view="current", select="focus"` and
pass its `snapshotRef` with another `current` selector or an `inputs` read.
The hosted index alone omits this reference. On `cursor_expired`, discard
partial fragments and refresh the focus before following its routes.

A supplement needs an earlier resolved target from the same issuer and
request with surviving text at arrival. Unnamed spans count. A supplement
pointing to a withdrawal, an unresolved link or a fully retired original
stays available for review. It cannot change focus, apply an exclusion or
establish a request-scoped opening.

An issuer may give a named part a nonempty `shareKey` for a specific
template role. One foreground copy can then supply the exact text of
continuing occurrences with the same issuer, part ID, scope and key. Each retains
its own address, obligations and receipt. Unresolved links, prior branches,
edits to that request, ambiguous targets or a single changed character
prevent sharing. The root task is always independent. In a delivery
explanation, `range` locates this occurrence and `bodyRange` the quoted
original in the same prompt. Both are half-open UTF-16 ranges. The
`sharedWith` reference identifies the occurrence providing that body.
Retired items keep their original `partId` or, for unnamed spans, the
half-open UTF-16 `sourceSpan` in the original input. An omitted item has
no rendered range.

Use optional `parts[].scope` only when the issuer knows the exact boundary.

| Scope | How the compiler treats the part |
|---|---|
| omitted | Keep the text in force. Never infer expiry from a later message or round. |
| `persistent` | Retain the requirement until an explicit edit or withdrawal. |
| `request` | Keep the requirement with its source and request ID. It can become review-only through an explicit declaration. |
| `reference` | Background only. Older copies can appear as exact read routes. |

For example, a trusted application can supply the following two inputs in
order. Here the time window belongs only to request A.

```json
[
  {
    "sourceKey": {"source":"desk","messageId":"m1","revision":"1"},
    "requestId":"A", "relation":{"kind":"new"},
    "original":"Use window A. Keep all tests.",
    "parts":[{"id":"window","start":0,"end":13,"scope":"request"}]
  },
  {
    "sourceKey": {"source":"desk","messageId":"m2","revision":"1"},
    "requestId":"B", "relation":{"kind":"new"}, "original":"Prepare B.",
    "focusRequestIds":["B"], "inactiveRequestIds":["A"]
  }
]
```

The uncovered instruction to keep tests still applies. A short part can
stay inline with a review-only label when a pointer would be longer.
`inactiveRequestIds` replaces the issuer's list of inactive requests. Omit
it to leave that list alone or pass `[]` to clear it. It only affects earlier
explicitly request-scoped parts from that issuer. An unresolved declaration
has no effect. Editing or withdrawing the declaration removes its exclusion.
New text under a reused ID inherits no exclusion. Selection by
`focusRequestIds` alone never narrows scope.

Within segmented inputs, continuing background and review-only parts may become read
routes. A focus, arrival, edit to the request, unresolved relation or prior
branch keeps the affected text visible. Full recovery and active reads
retain the text of every surviving part. Check `scope`, `inactiveBy` and
`requiresRevalidation` before acting. A surviving record can be historical
or for reference only.

A successful save returns `incoming.status=stored` and a local reference.
A duplicate source key with identical content returns the original reference.
A conflicting reuse is refused. Retain the sender's copy on `not_received`
or `unknown`. A prepared prompt does not confirm delivery to an external
recipient. Check the submission receipt separately.

Use `loopforge_status(view="help")` to list syntax topics. Add `topic` equal
to `memory`, `opening`, `inputs`, `history` or `compare` for one example and the relevant
rules. Help is static, needs no session and never returns task content.

In a hosted session, `loopforge_status({})` returns the current work index.
You can omit `view` with `select`, `section`, `topic`, `memoryIds` or `search`.
For example, `{"section":"revisit"}` lists review marks and `{"search":"import"}`
searches memory. Standalone callers include `loopId` for loop-specific reads.
Use `{"topic":"opening"}` without a loop for a continuing evaluation example.

- `current` with `select="focus"` gives a read-only orientation. It includes
  explicitly selected and other updated parts, counts of remaining parts,
  hard constraints, direct edits this round and read routes. A quiet round
  can have no selected parts while earlier requirements remain in force.
  Recheck permissions before relying on them.
- `current` without a selector gives a small index with the round, attempt, counts and read routes.
- `current` with `select="details"` reads active parts and before-observation references.
  This read leaves the workspace unchanged. Checkpoint rollback requires `loopforge_next` with `recovery`.
  Nonblank text outside named input parts remains active in its original
  position. Only a whole edit can address those unnamed spans.
- `inputs` with `select="initial"` reads the immutable initial acceptance,
  including its task, without requiring a later message reference. Pass
  `excerpt: {ref, start, end}` with the top-level `initialRef` and half-open
  UTF-16 task offsets to read an exact slice. Never split a surrogate pair.
  The same excerpt can be selected for review via `{kind:"initial", excerpt}`
  in an opening. The initial task stays available by exact read.
- `inputs` with `select="directory"` returns identities, original bounds,
  current positions and render decisions without source bodies. A position
  can remain active even if the display points to a shared copy. The display
  describes compilation only. For a controlled start, a trusted caller can
  pass a separate first `TrustedInput` to `SessionManager.create(start, first)`.
  Its relation must be new. Both are saved together before delivery. The
  public start tool cannot supply this argument. A trusted caller can use
  `receiveInput(handle, input, "initialize")` to populate an empty held round.
  Only an exact retry of its sole original can reuse the receipt. Later
  `receiveInput(handle, input)` calls append normally, even in the same round.
- `inputs` returns original texts, changes and unresolved links. Use
  `select="active"` for the same working resolution as `current`, or
  `select="read"` with `refs` for exact originals. Both whole reads and
  comparison bases include `unresolved`, `requiresRevalidation` and
  `positions`. A single original can contain active and retired parts.
  Add `partId` with one reference for the named text, bounds and status.
  Cancellation seals originals for reference. It leaves abandoned Dreams
  and uncommitted observations out of comparison results.
  To pin an input read, use `snapshotRef` or `work.deliveryRef` from
  `view="current", select="focus"`. Refresh that read on expiry.
  Working views show the
  direct edits behind surviving parts, retain all withdrawals and count
  earlier superseded parts in `earlierRetiredParts`. Omit the selector for
  all originals, retired text and intermediate changes.
- `memory` lists visible IDs and optional titles. When space permits, the
  first directory page includes `readCurrentExample` with ready-to-use
  `loopforge_status` arguments for its first complete ID. For example,
  `{"view":"memory","memoryIds":["import"]}` reads one
  current entry. Pass several IDs in the same array for an ordered batch.
  Use `search` alone for a case-sensitive match in ID, title or text. Each hit has
  an excerpt of up to 160 UTF-16 code units and a half-open range. Omit
  search and cursors on a new read. Add `versionRef` to one ID for full
  provenance at that version. Use `section="all"` for all current bodies.
- `history` reads committed rounds on the visible branch, including full report
  text. Select by `round`, an exact `filter`, or an ordered list of observation,
  report or transaction `refs`. Held work never creates a history entry.
- `history` with `select="timeline"` includes rollbacks and compact round positions.
  Use `start` and `end` for an inclusive range and `detail=true` for retained records.
- `history` with `select="compare"` reads one visible snapshot. Supply any of
  `basis`, `previous`, `current`. The last two are exact observation refs from
  current or committed history. Use an initial task, an input or named part,
  an exact memory version, an author report or a recorded observation as the
  basis. Reports and notes keep author provenance. The engine compares
  individual recorded fields only. Matching command configuration cannot
  establish identical inputs. A key missing on one side stays unknown.
  Keys absent from both are omitted. `fields` holds observation facts.
  `dimensions` compares provider-defined labels separately. Values from
  different providers or observation kinds are incomparable, even if equal.

```json
{
  "view": "history", "select": "compare",
  "basis": { "kind": "initial" },
  "previous": "<previous observation ref>", "current": "<current observation ref>"
}
```

A trusted local provider may use `SessionManager.recordToolObservation(handle, record)`
after a real tool response. Retain only approved fields. Optional
`dimensions` can describe a source in its own vocabulary, for example
`{"language":"de","audience":"editors"}`. Supply a flat map of nonempty
string labels. Names and values may use up to 256 UTF-16 units each,
without outer whitespace or control characters. Object prototype names
and `prototype` are reserved. The complete JSON map is limited to 4 KiB
in UTF-8. Labels never override identity, observation time or evidence.
Each provider must
use a stable opaque result ID and a Unix millisecond observation time. Record
only metadata, an opaque pointer with a declared lifetime, or an authorized
excerpt (up to 8 KiB, UTF-16 start offset). No transcript or command is
collected automatically. This API is unavailable to Agent tools. A write
returns a new handle. A duplicate returns its original ref. Conflicting
records, stale handles and references to later observations are rejected.
Pointers require provider confirmation, and reads never fetch them. A
retained excerpt only covers its recorded sample. These observations do
not change command gates, evidence posture or completion.

For paged reads, check `items` and `coverage`. Preserve the selectors, including
optional `pageSize`, and send `nextCursor` back as `cursor`. Restart on
`cursor_expired`. A single item may span several pages. Concatenate
`fragment.json` in offset order through `fragment.final`, then parse the JSON.
A complete page series covers the recorded observations, including any
original capture truncation. Reading preserves the handle.

These are local Vault operations. Use separate Vaults for distinct trust
domains. Cancellation seals matching received originals against further
writing. This release has no remote identity service.

### Memory controls in 4.2.0

New entries start shelved. Empty memory shows just the lookup route.
Create one with `{"upsert":[{"text":"…"}]}` in `memory_patch`. Each unnamed
entry receives its own ID in the receipt. Use that ID to edit. Pick an ID
yourself when referencing a new entry in the same patch.
Use `display: [{id: "plan", expanded: true}]` to keep a body visible, `false` to shelve it,
and `remove` to retire a current ID. A continuing evaluation can use
`show_next` for a shelved entry in the direct successor only. Explicit edits
or shelving cancel a temporary appearance. Recovery accepts only upserts.

```json
{
  "upsert": [{"id":"import","text":"Cache or delayed reply. Unresolved.","sources":["<localRef>"]}],
  "revisit": [{"op":"mark","id":"import"}]
}
```

Replace the placeholders with exact visible references. Source lists can cite
inputs, before observations, earlier committed after observations or previous
memory versions. A citation records author choice. Keep file paths in the
entry text. If a citation is rejected, correct the indicated `sources` index
and retry the patch. Omit `sources` or `title`
to inherit them. Clear with `[]` or `null` respectively. With `view="memory"`,
use `section="revisions"` and one ID in `memoryIds` for history, optionally filtered by
`textRef`. Use one ID in `memoryIds` with `versionRef` to inspect a single patch position.

Use `section="links"` with a single ID in `memoryIds` or a `sourceRef` for citations.
With `section="changes"`, pass a trusted input’s `sourceRef` to read later
additions to its request and edits to that message in local receipt order.
This query reads the visible history without registering a subscription.

MCP initialization advertises UTF-8 budgets under
`capabilities.experimental["loopforge/memory"]`. The serialized patch is
limited to 256 KiB. The memory body has 8 KiB for complete entries and
notices. Paged reads have a default 64 KiB budget per page including its cursor.
An oversized patch is refused atomically. Display omissions preserve stored
text and preference. A storage uncertainty requires resume and inspection
before retrying.

### Fresh conversations and delivery

The optional review count yields to explicit selections
when display space is tight. A missing reminder does not clear the mark.
Read `view="memory", section="revisit"` for the full list. A text-only edit
can leave a mark on earlier text (`earlierText`) and retain citations chosen
for older text (`inheritedSources`). The receipt reports `earlier_text` for
the mark. To reselect a citation, include it in the upsert's `sources`.
To move a mark to current text, issue `mark` again. These choices are independent.

Use `view=current select=task` to read initial acceptance, the declaration revision and active, withdrawn or unresolved input references. Trusted changes update this view even if the derived state file is disabled.

The draft preview reports effective edits, removals and
known gaps for provider pointers and results without retained text.

A Dream may prepare an ordered selection for a fresh conversation in
the current round. A retry in the same conversation keeps this selection pending.
In a continuing evaluation, use `scope="successor"` for the
direct next round. Both accept `scope="request"` with a trusted, still
active request. Choosing material never starts a conversation.
This hosted `loopforge_dream` call saves and selects a note. Standalone clients
add the current `submissionHandle` alongside `memory_patch`.

```json
{
  "memory_patch": {
    "upsert": [{"id": "order", "text": "The receipt may be older than the shipment. Check the original."}],
    "opening": {"scope": "held", "items": [{"kind": "memory", "memoryId": "order"}]}
  }
}
```

To revisit an original, add `{"kind":"input","ref":"<localRef>","partId":"<partId>"}`
to the same list. Copy both fields from one surviving named part in
`view="inputs", select="active"`. A revision, withdrawal or rollback can
invalidate a selection. Reopening a part grants no new authority. A selected
pointer expands in its own position even if another request already displays
the same text. Only the extra space counts against the work prompt budget.
If it cannot fit, the read route remains with `gap="display_budget"` in
the delivery explanation. Use `view="inputs", select="read"` to read it.

Select an observation with `{"kind":"observation","ref":"<observation ref>"}`.
Read it using `view="history", refs`. A new selection replaces the previous one, omission
keeps it while valid, and `opening: null` cancels it. Stop and recovery
patches omit this field. A changed or shelved entry drops out of the old
selection. Ordinary continuation keeps a request selection across rounds.
A request switch, unresolved relation or full withdrawal ends that scope.

Use `show_next` for display throughout the direct successor, including an
ordinary continuation. Work prompts rank it ahead of fresh conversation selections,
then persistent expansions. A shared memory appears once with all matching
reasons. The compiler protects requirements before optional bodies. Look up
an omitted entry explicitly. Use `view="current"` for orientation or `select="details"` for the full snapshot.
Reading neither delivers an opening nor changes the handle.

In standalone MCP use `loopforge_status(loopId, view="explain", section="delivery", deliveryRef)`
to inspect a work prompt. Filter by one ID in `memoryIds` or `sourceRef`. A range
indexes the raw prompt in UTF-16 code units with an exclusive end. Missing
historical records report `not_reconstructable`. A compiled plan proves only
what was rendered. A trusted application can call
`SessionManager.confirmOpening(handle, deliveryRef, instanceId)` after
verifying receipt in the intended instance. This saves the confirmed plan
without duplicating the prompt and issues the updated handle. MCP clients
cannot write acknowledgements through agent tools. The supervised adapter
uses private host control to confirm the instance and fence earlier writers.
Check `capabilities.experimental["loopforge/context"]` at initialization.
Embedded servers may set the second `McpServer` constructor argument to the
UTF-8 byte limit of a serialized MCP tool result. If a response cannot fit,
`delivery_unavailable` withholds the work prompt and handle. Inspect current
status and the saved receipt before resuming. A write may already have
succeeded. Paged reads account for the same limit.

### Verified continuations

On a same-invocation continuation (L1) or same-round retry (L0), a trusted
host can confirm receipt of the preceding delivery. Only unchanged named
references or material from an explicitly inactive request can then shrink
to `[unchanged · view=inputs select=read]`. The line keeps its label, local
reference and part ID. A previous read route alone cannot replace a body.
Unknown scope, unresolved edits, required constraints, rejection details and
explicitly selected material retain their normal display rules.

To retrieve the exact original, call `loopforge_status` with
`view="inputs"`, `select="read"`, `refs=[localRef]` and `partId`. Pass the
returned `deliveryRef` to pin the read or to inspect `section="delivery"`
in standalone Explain. For a shortened prompt, `continuation` gives the preceding
`baseDeliveryRef`, the current `fullDeliveryRef` and the UTF-8 `savedBytes`
in the prompt. Ranges describe the specific rendition selected by the ref.
The shortened rendition is available only while that work and owner are
live. If the ref expires, read the current source again. A standalone client
can inspect `work.deliveryRef` alongside the live handle. In a controlled
session the host verifies these bindings privately.

A private MCP peer with `continuation="native_receipt_v1"` can supply
`retainedPrompt` beside `arguments` on the next submission. For the initial
activated prompt this is the exact confirmed prompt hash. For later results
it is SHA-256 of the UTF-8 bytes of `JSON.stringify([promptText, metadataText])`
from the two native MCP text blocks. Only send it for an uninterrupted,
observed delivery in the same instance. Omit it on any uncertainty, including
compaction. The field is never an agent tool argument. Reads and opening
acknowledgements cannot establish continuity. Independent starts, recovery,
changed held work and missing evidence use the regular full compilation.

Optional `LOOPFORGE_MCP_TRACE` diagnostics record direction and byte count,
plus recognised method and tool names on requests. The trace excludes
payloads, RPC IDs, private host credentials and continuation proofs.

### Round results

Round results keep three kinds of facts separate: the **Agent report**
(`decision`, `blocker`), the **LoopForge decision** (`action`,
`loop_stop_reason`, `enforcement_reason`), and the persisted **Machine
evidence** (the round's `evidencePosture`). Explain, a terminal `stopDetail` and
`resume` of a stopped loop render the same blocks. `completed` records
the author's completion request after the required command check.

Read machine observations through `view="history"` or the derived state
file. During a rejected attempt, use `view="current", select="details"`
for its transient observations. The prompt keeps actionable findings.
The state file contains the task declaration, recent evidence, recovery
lineage, invocation and capability facts, prior findings and the current
round's answered Operator Assistance with provenance. It records a summary
of Loop Memory. Each Loop Memory
entry names the round that last changed its text (`(rN)`). Between evaluations,
`loopforge_dream` rewrites Loop Memory inside the held round against the
committed record. A Dream adds no round, runs no command and changes no
workspace. An effective Dream recompiles the held prompt with a new handle.
An unchanged patch returns `no_effect` with the same handle and no delivery
mode or prompt text. Both MCP and `SessionManager.dream` default to `effect`
for a change receipt. The host keeps the new handle in controlled sessions. Request `full` to obtain the
recompiled working prompt. Standalone clients can verify the derived state
file against the private `stateHash`. LoopForge returns the full prompt and a fallback reason if
other action information could have changed.
Use `revisit: [{id: "sample", op: "mark"}]` on an existing or newly upserted
memory. Read `view=memory section=revisit` for marked versions. Edits retain
the previous mark until re-marked, cleared or removed. Preview saved changes
with `view=current select=draft`. These reads leave the held work unchanged.

Use `view="current", select="task"` to check the full declaration at any
prompt level, including when the state file is disabled. Hard constraints
and the applicable operator answer stay inline. The prompt can link to
criteria and earlier material. The default budgets are 20,000 / 50,000 /
100,000 characters for L0 / L1 / L2. Protected content can exceed the budget.
The memory section has a separate display budget. Loop Memory is derived
from the current branch and held Dreams. It does not feed the round gate. Older history is
available through `loopforge_status(view="history")`. Use `round` or
`refs` for a specific lookup. Add `select="timeline"` for Replay with optional
inclusive `start` and `end`, or `select="compare"` for evidence comparison.
Both Replay and the standalone `view="explain"` accept an exact `filter` on
`transactionId`, `checkpointId`, `memoryId`, `commandId`,
or `filePath`. Supplied fields must all match the same committed record.
An explicit filter requires at least one known key and nonblank strings.
Whitespace is preserved during comparison. A `checkpointId` matches a before
or mid checkpoint, a rollback target, or a committed recovery backup.
Detailed Replay names the last two separately as `targetCheckpointId` and
`backupCheckpointId`. A backup lookup identifies the owning directive
for export and never makes the backup a restore point.
Queries search the active committed branch before paging. Replay returns
compact positions in `items` by default. Set `detail=true` for retained reports,
observations and memory operation IDs. The row kind identifies an evaluation,
a rollback or a legacy envelope. A legacy envelope cannot satisfy a filter.
Explain includes an additional `loop` item with the loop-wide facts.
Both support `pageSize`. Standalone Replay and Explain return `snapshotRef`.
Hosted Replay leaves it out. Keep the selectors and
repeat with `cursor=nextCursor` until there is no next cursor. Join ordered
`fragment.json` strings through `final=true` before parsing an oversized row.
Restart an expired query and check `gaps` for missing evidence.
For example,
`loopforge explain LOOP_ID --memory-id release --command-id verify --json`
finds evaluations that both touched `release` and observed `verify` in the
after phase, including failures. A path query uses only the round's
persisted Git observation, so unknown coverage stays unknown. Replay and
Explain list memory operations by ID. Use `view="memory"` with `memoryIds`
and `section="revisions"` to read patch history. Omit `section` for current text. Objective, integrity and
terminal state remain loop-wide.

Explain pages through all matches when `round` is omitted. For common command IDs,
use a Replay page to locate a round, then request Explain with that round.
In a source checkout, `npm run measure:history` compares response text sizes
on 10, 100 and 1,000 synthetic rounds. Run `npm run measure:context` for an
offline standalone MCP profile. It measures prompt, metadata, explicit reads
and the state file separately in UTF-8 bytes. The state file stays on disk
unless a client reads it. Hosted sessions expose a different tool catalog
and shorter receipts.

The work prompt identifies the round and any retry, current changes, hard
constraints, task and memory lookups, selected notes and direct handoff. A
fresh conversation gets completion steps and round guidance once. Later
rounds in that conversation get a one-line submission reminder. Use the
live tool schemas for field meanings. The state file records invocation duration.

Keep related changes and checks together. Save a judgment mid-round with
`loopforge_dream`. Use `loopforge_next` when a coherent result is ready.
There is no fixed cadence or round cap. These are minimal hosted calls.
Standalone clients add the current `submissionHandle` at the top level.

```json
{"evaluation":{"decision":"continue","next_context":"same_invocation"}}
```
```json
{"evaluation":{"decision":"complete"}}
```
```json
{"evaluation":{"decision":"blocked","blocker":"Need the missing trace"}}
```

Omit `memory_patch` from an evaluation or recovery when nothing changed.
LoopForge records an empty patch in that case. Recovery only accepts upserts.
Dream requires a patch.

Only `continue` takes `next_context` (also `fresh_invocation`) and may set
`memory_patch.show_next` or `memory_patch.opening`. Only `blocked` takes `blocker` (1–500 UTF-16 code
units after trimming). Omit forbidden keys entirely. Optional `output_summary`
and `worker_results` are author reports. Omit `agentId` if unknown. Summarize progress, failed work and open
questions for the direct successor, who can read the committed summary with
`view=current select=handoff`. A fresh successor receives the short summary or a link. Worker outcomes are local to workers.
Consult `loopforge_next` for the full field descriptions.

Keep memory operations inside `evaluation.memory_patch` when submitting a round.
For rollback, put `target_checkpoint_id` and `reason` inside top-level
`recovery`. Nesting a rollback or a relay inside `evaluation` returns
`evaluation_invalid` and leaves the round open for correction. For mid-round
edits, send `memory_patch` directly to `loopforge_dream` and check `dream.applied`.

In hosted mode a successful fresh handoff or stop ends the old conversation
without returning a tool reply to it. The supervisor receives the result.
After an evaluation, `submission_receipt` summarizes the disposition,
exceptional report handling and derived changes. An explicit checkpoint
recovery reports the verified target and redo round under `recovery`.
For a live loop, `loopforge_status(view="session")` shows the observation
posture and latest committed `last_submission`. A rejection leaves that
receipt pointing to an earlier commit or null. Use the live rejection receipt
and `view="current", select="details"` for this attempt. For aggregate counts
use `view="loop"`.

Use standalone MCP for `audit` and `explain`. When available,
`loopforge_operator_assist` with `operation="request"` records a
durable question and pauses the held round. `operation="respond"`
delivers the operator's actual answer, recompiles the SAME round/attempt with an
`Operator Assistance` section containing the answer, and changes the work version. The answer is
operator-provided guidance (relayed by the Agent; not machine-verified), never a
permission or Machine Evidence, and the Agent decides whether to use it. See the
MCP tool schemas for exact input shapes. A controlled host binds requests and replies.
While waiting, `loopforge_next`, `loopforge_dream`, `loopforge_checkpoint` and
a different question return `assistance_pending`. Check `pendingOperatorRequest`
in `loopforge_status(view="session")`. For `awaiting_operator`, ask the recorded
question and relay the actual answer. For `answered_prompt_pending`, have the
lifecycle owner resume to publish the saved answer. Keep the full payload
unchanged when repeating a request. A standalone client repeating an identical response
with the live handle receives an acknowledgement with `answeredRequestId`.
A repeated answer leaves the handle unchanged. A standalone client can
recover the question with `loopforge_resume`. The controlled host clears
its pending question after publication. Inspect the session if an answer
reply is lost. Only standalone clients supply `pendingOperatorRequest.requestId`
and the returned handle to relay the answer. For a disconnected hosted loop,
use the [adapter recovery steps](https://github.com/kyrielrving11/LoopForgeAdapter/blob/main/docs/USER-GUIDE.md#answer-a-saved-question).
A paused or stalled session can resume. Only `completed`, `blocked` and
`cancelled` reach terminal listeners.

## Evidence and acceptance

Configured observations and commands let LoopForge record machine-visible facts
beside Agent claims. Git observes the complete tracked and non-ignored untracked
workspace boundary. Explicitly configured commands run with an executable and
argument list, without a shell, and are restricted to the workspace. Command
evidence is disabled by default. Unavailable or unknown observations remain
unknown; they are not treated as a pass or an empty diff.

The persisted evidence posture is a pure observation: command status, exit code,
`required`, the three-state `entrypointChanged` fact, the Git workspace delta,
and inter-round drift. It carries no verdict, success boolean, acceptance label,
findings or file list. The gate retries `complete` if a required after-command
did not pass. The retry keeps prior Dreams and discards the evaluation patch.
A missing collection result interrupts the attempt before commitment.

The Operator may bind success criteria to configured, enabled, after-capable
command ids at loop start (`criterionBindings`). Bindings are immutable
declaration metadata rendered beside the criterion as `verify_with`; LoopForge
does not label criteria, evaluate bindings per round, freeze command hashes or
derive a stop reason from them. Strictness comes only from configuring a
command as `required: true`. The operator task, hard constraints and criteria
stay immutable. Keep working hypotheses in Loop Memory.

Progress is a Git workspace fact with an explicit coverage range. There is no
window verdict or stall rule: replay renders each round's own progress fact. A
custom observation is an ordinary report: it is shown in replay and explain as
raw observation data, but it cannot supply a progress fact or affect any
decision.

## Recovery and durable history

The Agent may request recovery to a workspace checkpoint: the automatic
before-image of a prepared round or an explicit mid-round savepoint created with
`loopforge_checkpoint`. Take `checkpointId` from the live session or checkpoint
receipt. For earlier visible rounds, use `view="history", select="timeline",
detail=true` and copy `checkpoints[].checkpoint_id` into `recovery.target_checkpoint_id`.
LoopForge resolves the checkpoint through the current
branch's transaction refs, records a rollback directive, then executes and
verifies the restore itself against the manifest's complete Git boundary and
recorded HEAD. Only after verification does it issue the redo prompt. If a
restore fails after commit, the directive stays pending and the session is
`stalled`. Inspect the workspace and preserve new changes, then have the
lifecycle owner resume the same directive. Do not resubmit recovery.
Redo continues on the active child branch. Abandoned evaluations are excluded
from its visible history. A
recovery request can include an upsert-only `memory_patch`, committed atomically with the directive and visible only
on the new child branch. The directive
records the Agent's reason, the target, machine-observed skipped files,
abandoned rounds, the carried memory entries and the transaction binding; it
copies no Agent assumptions or reported discoveries from the abandoned branch.
The Recovery Brief states the real restore marker (or `restore NOT verified`).
A same-round redo replaces
that numeric round's feedback slot, so the abandoned evaluation is not retained
as a second copy. Explain, replay, audit and the receipt expose the committed
checkpoints/restore marker and the directive digest.

### Recovery backup and limits

Run from the repository root. A checkpoint identifies HEAD, the symbolic
branch or detached state, stage-zero index entries and worktree fingerprints.
Unmerged, intent-to-add, sparse, assume-unchanged and gitlink entries are
unsupported. A checkpoint error leaves ordinary evaluation available. Use the
original branch for recovery. Ignored untracked files and submodule contents
are outside coverage.

Before committing a rollback, LoopForge saves working and staged bytes
locally. Copies can contain sensitive material. They stay in the local store
and are never selected as redo targets. Retrieve a committed copy with
the transaction ID in Explain or the recovery receipt.

```bash
loopforge recovery export --loop LOOP_ID --transaction TRANSACTION_ID --output ../recovered --json
```

Choose a new or empty directory outside the workspace and store. Compare
the staged tree in `index/` with `worktree/`. The metadata in `recovery.json`
includes file modes and missing paths. Link targets are exported as inert
text. Export never installs an index or updates a branch.

Restore is file-by-file. Avoid concurrent editing. On unexpected drift,
inspect the reported paths, preserve new work and reconcile with the
backup or target before resuming the same directive. Files are synced
before atomic publication. Parent directory sync is skipped on Windows.
Actual power-loss persistence depends on platform and storage guarantees.

Committed typed round documents and committed governance event documents in
the Vault are the factual source. `CommittedRoundView` and the governance
projection are the shared history read model, and `CanonicalLoopState` is
compiled from committed facts. Prompts, status views, replay, audit, explain,
and the optional state file are read or derived views. The state file is
regenerable and is not a second source of truth.

The prompt contains the current position, changed facts, hard constraints,
a task route, direct handoff, selected Loop Memory and a submission contract. Field details stay in the `tools/list` schema, tagged by
`guidanceId`. It is not a replay of host memory or an unbounded conversation
summary, and the state file is a derived reference rather than a second fact
source. LoopForge does not execute the coding task, automatically plan or
decompose it, or guarantee task completion.

## TypeScript API

The package exposes these entry points:

```text
loopforge          engine, protocol, policy, storage, compiler, evidence, MCP
loopforge/compiler prompt compiler helpers
loopforge/replay   read-only ReplayBackend
loopforge/mcp      MCP server entry point
```

The main entry exports `createEngine`, `LoopForgeEngine`, `FileLoopStore`,
`compileLoop`, `ReplayBackend`, `McpServer`, `SessionManager`, and protocol
types. Type declarations are emitted in `dist/`.

```ts
import { createEngine, FileLoopStore, compileLoop } from "loopforge";
```

Use the generated declarations for exact signatures and input types.

## Policy and storage

Policy requires the string `"18"` in `version`, strict JSON types and distinct command names.
Explicit booleans must be true or false. Invalid values fail with
`policy_invalid`. More than `evolution.max_start_criteria` distinct criteria
(default 12) fails with `invalid_argument`. Adjust the limit before starting.
A prepared context records prompt preparation only. If compilation stalls
after commitment, use `loopforge_resume` to recover the successor. Earlier
transactions are legacy. No migration.

Runtime policy is read from `loop_policy.json` in the selected workspace. A
missing file uses defaults; a present but invalid file is reported as
`policy_invalid`. Durable loop data lives under
`.loopforge/loops/<sha256(loopId)>/`: `metadata.json` is the directory that
names content-addressed `history/rounds` and `history/governance` segments,
`session.json` holds the session, and `boundaries/`, `checkpoints/`, `indexes/`
and `objects/` hold immutable supporting material. 4.2.0 uses Loop Store
schema 3. Schemas 1 and 2 report `legacy_store`. Use the matching old runtime
for existing tasks and a fresh loop ID for 4.2.0. Regenerable state views live under
`.loopforge/state/`. When enabled, the state directory reserves direct
`<loopId>-state.md` files and their atomic-write temporary names. Sibling
project files outside the vault remain visible to Git and checkpoints.

Evidence commands are explicitly configured and disabled by default. Operator
assistance is a collaboration action, not a policy switch. `loopforge doctor`
reports policy validity, storage readiness, provider registration, command
configuration, and evidence posture. It executes a command only when
`--repeat-command NAME` is explicitly supplied.

## Development

Run from this directory:

```bash
npm run check
npm run build
npm test
npm run verify:artifacts
```

The build generates `../loopforge-protocol.json` and `dist/`. Edit protocol
types in `src/protocol.ts` first, then build to regenerate artifacts. Do not
edit generated files by hand.

## License

MIT
