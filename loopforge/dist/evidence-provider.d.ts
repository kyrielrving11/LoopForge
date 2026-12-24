/** EvidenceProvider — Pluggable machine-observation capture (v1.18 / v3.8).
 *
 * v3.8: providers produce `MachineObservation`s, not ad-hoc snapshots. A
 * configured provider ALWAYS yields an observation: unavailability, timeouts,
 * errors and aborts are recorded as observations with the matching status and
 * are never silently filtered out of the round's factual record. Only
 * observations can create a `verified` fact — agent self-reports never can.
 *
 * Built-in: GitEvidenceProvider — git file state capture with parallel async
 * execution (v2.0.1), plus explicitly configured shell-free command providers.
 */
import type { CommandObservation, ConfiguredCapability, EvidenceCapability, MachineObservation, ObservationStatus, ObservedCapability, ProgressCoverage } from "./protocol.js";
import type { BoundaryCapture, BoundaryMaterializer } from "./git-boundary.js";
import type { BoundaryObjectStore } from "./workspace-boundary.js";
export { captureGitFileStateAsync } from "./git-boundary.js";
export type { GitCaptureResult, GitCaptureStatus, GitFileState, GitTrackedEntry, } from "./git-boundary.js";
import type { CommandEvidencePolicy, LoopPolicy } from "./policy.js";
/** Stable across process restarts of one logical attempt. Omitted for
 *  unscoped library captures. Never a cache key for a command result. */
export interface VerificationScope {
    branchId: string;
    round: number;
    attempt: number;
}
export interface EvidenceCaptureContext {
    verificationScope?: VerificationScope;
    /** Aborted when the provider exceeds its configured deadline. */
    signal: AbortSignal;
    timeoutMs: number;
    loopId?: string;
    phase: "before" | "after";
    /** Workspace root override (tests capture against temp repos). */
    cwd?: string;
    /** v3.9.8: when present, the Git provider materializes dirty/untracked
     *  content in the SAME boundary scan that produces the evidence. */
    materializer?: BoundaryMaterializer;
    /** v3.9.8: receives the captured boundary (fingerprints/head/contents) so a
     *  checkpoint can be built without re-hashing the workspace. */
    boundarySink?: (boundary: BoundaryCapture) => void;
    /** v3.9.8: hard cap on the boundary path count; only meaningful together
     *  with a materializer. A larger boundary yields an explicit error instead
     *  of a truncated map. */
    maxPaths?: number;
    /** v4.1.0: when present, the Git provider writes the captured boundary
     *  object BEFORE returning the observation and carries its hash. A put
     *  failure yields a non-observed synthetic observation — never an inline
     *  fallback. */
    boundaryStore?: BoundaryObjectStore;
    /** v4.1.4: the trusted round-start entrypoint fingerprints. A command's
     *  after-phase observation keeps an entrypoint that existed at round start
     *  but was deleted during the round, so the deletion is a recorded change. */
    entrypointTrust?: Readonly<Record<string, string>>;
}
export type EvidenceCaptureResult = MachineObservation | null | Promise<MachineObservation | null>;
export interface EvidenceProvider {
    /** Unique provider name. Used in policy to enable/disable. */
    readonly name: string;
    /** Observation kind this provider produces (used for the synthetic
     *  unavailable/timeout/error observations too). */
    readonly kind: MachineObservation["kind"];
    /** Capture an observation. Returns null when the provider is structurally
     *  unavailable (e.g. not a git repository); the collector converts that
     *  into an explicit `unavailable` observation rather than dropping it. */
    capture(context?: EvidenceCaptureContext): EvidenceCaptureResult;
}
export interface EvidenceCollectOptions {
    verificationScope?: VerificationScope;
    timeoutMs?: number;
    loopId?: string;
    phase?: "before" | "after";
    /** Workspace root override; command providers and the Git provider use it. */
    cwd?: string;
    /** v3.9.8: enables content materialization in the same Git boundary scan. */
    materializer?: BoundaryMaterializer;
    /** v3.9.8: receives the Git boundary captured by this collection. */
    boundarySink?: (boundary: BoundaryCapture) => void;
    /** v3.9.8: boundary path cap for a checkpoint-bearing capture. */
    maxPaths?: number;
    /** v4.1.0: the operation's cancellation signal. Merged with the per-provider
     *  timeout controller: either abort cancels the capture. An aborted
     *  collection is NEVER a committed observation — the caller's guard rejects
     *  the round before the transaction runs. */
    signal?: AbortSignal;
    /** v4.1.0: content-addressed boundary store; see
     *  EvidenceCaptureContext.boundaryStore. */
    boundaryStore?: BoundaryObjectStore;
    /** v4.1.4: see EvidenceCaptureContext.entrypointTrust. */
    entrypointTrust?: Readonly<Record<string, string>>;
}
export type EvidenceProviderFactory = () => EvidenceProvider;
/** Register a provider factory used by policy-driven collectors. */
export declare function registerEvidenceProvider(name: string, factory: EvidenceProviderFactory): void;
export declare function unregisterEvidenceProvider(name: string): boolean;
/** v3.8: Whether a provider factory is registered for this name. Readiness
 *  of the RUNTIME (PATH resolution, executables) is a `doctor` concern and is
 *  deliberately not part of the hashed capability. */
export declare function isProviderRegistered(name: string): boolean;
/** v4.1.4: whether a command's entrypoint changed in this round — a FACT,
 *  never a gate.
 *
 *  Two independent arms are unioned:
 *  - the round-start trust baseline (`drifted`), which is absolute and covers
 *    entrypoints Git cannot see (gitignored files);
 *  - the observed Git change set, when the boundary pair was comparable.
 *
 *  Returns true when an entrypoint changed, false when every entrypoint
 *  resolves and was observably unchanged, and null when there is no resolvable
 *  entrypoint or neither a baseline nor a comparable Git boundary exists.
 *  `null` is never treated as "unchanged". */
export declare function commandEntrypointChanged(observation: MachineObservation, git: GitDeltaState, drifted?: ReadonlySet<string>, baselineAvailable?: boolean): boolean | null;
/** v3.8: Live capability derived from observations. Rendered only — never
 *  hashed, never persisted independently (it is a pure function of the
 *  observations it is given). v4.1.4: an entry the observations do not
 *  cover is unknown (`null`), never `unavailable`: only a capture can report
 *  a provider unavailable. */
export declare function deriveObservedCapability(observations: ReadonlyArray<MachineObservation>, configured: ConfiguredCapability): ObservedCapability;
/** v3.8: Human-readable capability warnings for start/resume/status. A loop
 *  with no machine verification can still run — its success claims are simply
 *  recorded as `insufficient` instead of `verified`.
 *
 *  v3.8.2: `policy` is read for the per-command entrypoint warning. The three
 *  checks above it speak only when capability is ABSENT (no provider, no
 *  command, a dead provider); this one speaks when a command IS configured but
 *  its true entrypoint is unobservable — the case where a reader would
 *  otherwise believe the runtime is watching files it cannot see. Derived from
 *  policy alone (no probing): the predicate is the same `isPackageManager-
 *  Command` the entrypoint resolver uses, so the warning and the check that
 *  would (not) fire can never disagree. */
export declare function capabilityWarnings(configured: ConfiguredCapability, policy: LoopPolicy, observed?: ObservedCapability): string[];
/** v3.8: The ONE capability derivation. Everything that speaks about
 *  capability — `RoundDriver.prepare()`, MCP start/resume/next/status, the
 *  capability warnings — reads this, so the surfaces cannot drift into
 *  different stories about what the runtime can observe.
 *
 *  `available` is provider-REGISTRY state (code, not policy): it is rendered
 *  and reported by `doctor`, never hashed. The hashed half stays
 *  `deriveConfiguredCapability(policy)` inside the canonical state. */
export declare function deriveEvidenceCapability(policy: LoopPolicy, observations?: ReadonlyArray<MachineObservation>): EvidenceCapability;
/** An absent result is a broken collection, even for an optional command.
 * A real unavailable, failed or timed-out observation remains valid evidence. */
export declare function assertCommandCoverage(observations: readonly MachineObservation[]): void;
/** v3.9.9: THE per-kind base observation schema table. Custom observations
 *  keep base 1; only their nested progress snapshot moved to inner 2. */
export declare function expectedObservationSchemaVersion(kind: "git" | "command" | "custom"): 1 | 3;
/** v4.0.1: the base observation-envelope judgment shared by the collector's
 *  parser and the legacy report. Custom `data` is opaque provider display
 *  data; an old `progress` key is ignored rather than rejected. */
export interface ObservationVersionIssue {
    envelope: "observation";
    schemaVersion: number;
    reason: "schema" | "malformed";
}
export declare function observationVersionIssue(kind: unknown, schemaVersion: unknown, data: unknown, _status?: unknown): ObservationVersionIssue | null;
/** Collects observations from all configured providers (always async).
 *
 * v3.8: every configured provider produces exactly one observation per
 * collection. A provider that returns null, throws, times out, or is aborted
 * yields an observation with `unavailable` / `error` / `timeout` / `aborted`
 * — the round's factual record keeps the gap instead of hiding it. */
export declare class EvidenceCollector {
    private providers;
    constructor(providers: EvidenceProvider[]);
    /** Build the collector described by loop_policy.json. Every configured name
     *  yields exactly one provider, in configuration order: a name with no
     *  registered factory gets `unregisteredProvider`, which records
     *  `unavailable` rather than letting a configured provider vanish without a
     *  trace. */
    static fromProviderNames(providerNames: string[]): EvidenceCollector;
    /** Build built-ins and explicitly configured command providers. */
    static fromPolicy(): EvidenceCollector;
    /** Capture all providers with a phase barrier: before = Git boundary first,
     *  then commands/custom; after = commands/custom first, then Git. The
     *  returned array still follows provider declaration order. */
    collectAsync(options?: EvidenceCollectOptions): Promise<MachineObservation[]>;
    private captureProvider;
}
/** v3.8.3: The round-start state of every enabled after-capable command's
 *  entrypoint files — the TRUSTED baseline the tamper check compares against.
 *
 *  Taken from the filesystem, not from a git observation: `git diff` lists
 *  only tracked-and-dirty files, so an entrypoint that is gitignored would be
 *  absent from BOTH sides of a git-based comparison and a script created this
 *  round would read as "unchanged". Absent candidates are recorded as
 *  `"missing"` rather than dropped — that absence is exactly what makes
 *  "created during this round" detectable.
 *
 *  Captured when a round is PREPARED, never when tampering is detected: a
 *  baseline written at detection time could never catch its own first
 *  occurrence. */
export declare function captureEntrypointTrust(policy: LoopPolicy, workspace?: string,
/** Test/portability seam; the runtime always uses the host platform. */
platform?: NodeJS.Platform): Record<string, string>;
/** v3.8.3: One entrypoint file that no longer matches its round-start state,
 *  with the state it must return to for the round to be verifiable.
 *
 *  `absent` is the case the old delta rule could not describe: the file did
 *  not exist when the round started, so it was CREATED by this round and
 *  cannot back a claim in it. There is nothing to restore — "keep it stable"
 *  is not an instruction the agent can carry out — which is why the recovery
 *  message must distinguish the two. */
export interface EntrypointDrift {
    file: string;
    roundStart: "present" | "absent";
}
/** v3.8.3: The entrypoint files whose content no longer matches the trusted
 *  round-start baseline — the ONE derivation of "this command's script was
 *  changed during the round". The delta rule (does the file appear in the
 *  round's git change set?) cannot answer this on its own: a gitignored
 *  entrypoint is invisible to it, and a baseline re-derived from the current
 *  tree would launder the change. This comparison does not read git at all. */
export declare function driftedEntrypoints(trust: Record<string, string> | undefined, workspace?: string): EntrypointDrift[];
/** v4.0.9: the info-only inter-round workspace drift fact.
 *
 *  It compares the previous committed round's after Git boundary with this
 *  round's before Git boundary. It never feeds a gate, acceptance or
 *  success; an unobservable side stays `unknown`, never an empty change set. */
export declare const INTER_ROUND_DRIFT_CAP = 50;
export declare function deriveInterRoundDrift(input: {
    previousRound: number | null;
    previousAfter: ReadonlyArray<MachineObservation> | null | undefined;
    currentBefore: ReadonlyArray<MachineObservation> | null | undefined;
    restore: boolean;
    gitConfigured: boolean;
}): import("./protocol.js").InterRoundDrift;
/** The workspace files a command's execution depends on, resolved
 *  statically: the script it names on its own command line, plus package.json
 *  when a package manager is what runs it. Exported for the pure-function
 *  test — spawning a real package manager is not portable (a bare `npm`
 *  cannot be spawned without a shell, and the runtime uses `shell: false`). */
export declare function resolveEntrypointFiles(executable: string, args: string[], cwd: string, workspace?: string,
/** Test/portability seam; the runtime always uses the host platform. */
platform?: NodeJS.Platform,
/** v4.1.4: the trusted round-start fingerprints (`captureEntrypointTrust`).
 *  A candidate that is absent NOW but was present when the round started
 *  was deleted during the round. It stays in the set, so the posture
 *  reports the deletion as `entrypointChanged: true` instead of dropping
 *  the file and reading "unchanged" (or "unknown") from what remains. */
roundStartTrust?: Readonly<Record<string, string>>): string[];
/** Explicit, shell-free verification command. Disabled unless configured. */
export declare class CommandEvidenceProvider implements EvidenceProvider {
    readonly name: string;
    readonly kind: "command";
    private readonly config;
    private readonly configHash;
    constructor(config: CommandEvidencePolicy);
    capture(context?: EvidenceCaptureContext): Promise<CommandObservation | null>;
    /** v4.1.4: the observation for a capture the collector ended instead of
     *  this provider (see `failedCapture`). It still names this command —
     *  `commandId`, `required`, argv and config hash — so the failure stays
     *  attributable: the posture lists it, and a required command that did not
     *  pass still contradicts a success claim. */
    failedObservation(phase: "before" | "after", startedAt: number, status: ObservationStatus, detail: string): CommandObservation;
    private observation;
}
export declare class GitEvidenceProvider implements EvidenceProvider {
    readonly name = "git";
    readonly kind: "git";
    capture(context?: EvidenceCaptureContext): Promise<MachineObservation | null>;
}
/** v4.0.1: the Git workspace progress fact. It reports what the machine
 *  observed — never a vote and never a policy. `null` means the provider
 *  produced no progress fact (command/custom observations). */
export interface ObservationProgress {
    kind: "git";
    coverage: ProgressCoverage;
    /** The only authority. */
    state: "changed" | "unchanged" | "unknown";
    /** The provider's completeness assertion — display/diagnosis only. */
    complete: boolean;
    detail?: string;
}
/** v3.9.1: One provider's derived before→after view. `before`/`after` are
 *  references to the persisted observations — never copies, never mutated.
 *  Only `changedFiles` is a derived fact; it is null for every non-Git
 *  provider (command entrypoints are not a change set) and for any Git pair
 *  whose boundary cannot be compared. */
export interface ObservationDelta {
    providerId: string;
    kind: MachineObservation["kind"];
    before: MachineObservation | null;
    after: MachineObservation | null;
    /** Git only. [] = observed no change; null = unknown.
     *  command/custom always null (no file-change concept). */
    changedFiles: string[] | null;
    /** v3.9.9: this provider's before→after progress fact, or null when the
     *  provider reports no progress at all. Consumers select the facts they
     *  need by (kind, coverage) — nothing aggregates globally anymore. */
    progress: ObservationProgress | null;
}
/** Stable display key for a coverage descriptor — derived only, never
 *  persisted, never used as an identity substitute for exact comparison. */
export declare function coverageKey(coverage: ProgressCoverage): string;
/** The Git change set for a round, with applicability kept distinct from
 *  observability: no Git provider is `not_applicable`; a Git provider whose
 *  boundary cannot be compared is `unknown` (never an empty set). */
export type GitDeltaState = {
    state: "not_applicable";
} | {
    state: "unknown";
} | {
    state: "observed";
    changedFiles: ReadonlySet<string>;
};
/** The ONE before→after derivation. Delta entries are one per
 *  kind+providerId in the union of both collections, in deterministic order.
 *  Missing sides and duplicate keys are explicit; they never masquerade as an
 *  observed no-change. */
export declare function deriveObservationDeltas(before: readonly MachineObservation[], after: readonly MachineObservation[]): ObservationDelta[];
/** Resolve the round's Git change state once. No Git provider =
 *  not_applicable; any Git delta with an unknown change set = unknown; else
 *  the union of every observed Git change set. */
export declare function gitDeltaState(deltas: readonly ObservationDelta[]): GitDeltaState;
/** The after-phase observations referenced by a delta collection. */
export declare function afterObservations(deltas: readonly ObservationDelta[]): MachineObservation[];
//# sourceMappingURL=evidence-provider.d.ts.map