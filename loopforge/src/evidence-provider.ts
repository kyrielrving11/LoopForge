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

import { createHash } from "node:crypto";
import {
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { relative, resolve, sep } from "node:path";
import { resolveCommandLaunch } from "./command-launch.js";
import { GIT_OBSERVATION_SCHEMA_VERSION } from "./protocol.js";
import type {
  CommandObservation,
  ConfiguredCapability,
  EvidenceCapability,
  MachineObservation,
  ObservationStatus,
  ObservedCapability,
  ProgressCoverage,
} from "./protocol.js";
import {
  GIT_WORKSPACE_COVERAGE,
  gitMotionSignal,
  observedGitHead,
} from "./git-motion.js";
import { containInWorkspace } from "./workspace.js";
import { isRecord } from "./token-utils.js";
import { captureBoundary, GitCaptureFailure } from "./git-boundary.js";
import type { BoundaryCapture, BoundaryMaterializer } from "./git-boundary.js";
import {
  boundaryObjectFromCapture,
} from "./workspace-boundary.js";
import type { BoundaryObjectStore } from "./workspace-boundary.js";

// v3.9.8: the Git boundary implementation moved to git-boundary.ts so evidence
// and workspace checkpoints share ONE scan. These re-exports keep the existing
// test/library surface stable.
export { captureGitFileStateAsync } from "./git-boundary.js";
export type {
  GitCaptureResult,
  GitCaptureStatus,
  GitFileState,
  GitTrackedEntry,
} from "./git-boundary.js";
import { commandConfigHash, deriveConfiguredCapability, getPolicy, normalizeCommandConfig, runtimeWorkspacePaths } from "./policy.js";
import type { CommandEvidencePolicy, LoopPolicy } from "./policy.js";
import { logEvent } from "./observability.js";
import { policyMetrics } from "./policy-metrics.js";

// ── Types ──────────────────────────────────────────────────────────────────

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

export type EvidenceCaptureResult =
  | MachineObservation
  | null
  | Promise<MachineObservation | null>;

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

const providerFactories = new Map<string, EvidenceProviderFactory>();

/** Register a provider factory used by policy-driven collectors. */
export function registerEvidenceProvider(
  name: string,
  factory: EvidenceProviderFactory,
): void {
  if (!name.trim()) throw new Error("Evidence provider name must not be empty");
  providerFactories.set(name, factory);
}

export function unregisterEvidenceProvider(name: string): boolean {
  if (name === "git") return false;
  return providerFactories.delete(name);
}

/** v3.8: Whether a provider factory is registered for this name. Readiness
 *  of the RUNTIME (PATH resolution, executables) is a `doctor` concern and is
 *  deliberately not part of the hashed capability. */
export function isProviderRegistered(name: string): boolean {
  return providerFactories.has(name);
}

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
export function commandEntrypointChanged(
  observation: MachineObservation,
  git: GitDeltaState,
  drifted: ReadonlySet<string> = new Set(),
  baselineAvailable = false,
): boolean | null {
  if (observation.kind !== "command") return null;
  const entrypoints = Array.isArray(observation.data.entrypointFiles)
    ? observation.data.entrypointFiles.filter(
        (file): file is string => typeof file === "string")
    : [];
  if (entrypoints.length === 0) return null;
  const gitFiles = git.state === "observed" ? git.changedFiles : null;
  if (entrypoints.some((file) =>
    drifted.has(file) || (gitFiles?.has(file) ?? false))) {
    return true;
  }
  if (git.state === "observed" || baselineAvailable) return false;
  return null;
}

/** v3.8: Live capability derived from observations. Rendered only — never
 *  hashed, never persisted independently (it is a pure function of the
 *  observations it is given). v4.1.4: an entry the observations do not
 *  cover is unknown (`null`), never `unavailable`: only a capture can report
 *  a provider unavailable. */
export function deriveObservedCapability(
  observations: ReadonlyArray<MachineObservation>,
  configured: ConfiguredCapability,
): ObservedCapability {
  const latest = new Map<string, ObservationStatus>();
  const latestCommand = new Map<string, { status: ObservationStatus; configHash: string }>();
  for (const observation of observations) {
    latest.set(observation.providerId, observation.status);
    if (observation.kind === "command") {
      latestCommand.set(observation.data.commandId, {
        status: observation.status,
        configHash: observation.data.configHash,
      });
    }
  }
  return {
    providers: configured.providers.map((provider) => ({
      providerId: provider.providerId,
      status: latest.get(provider.providerId) ?? null,
    })),
    commands: configured.commands.map((command) => {
      const seen = latestCommand.get(command.commandId);
      return {
        commandId: command.commandId,
        status: seen?.status ?? null,
        configHash: seen?.configHash ?? command.configHash,
      };
    }),
  };
}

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
export function capabilityWarnings(
  configured: ConfiguredCapability,
  policy: LoopPolicy,
  observed?: ObservedCapability,
): string[] {
  const warnings: string[] = [];
  if (!configured.observationConfigured) {
    warnings.push(
      "No evidence provider is configured — the runtime observes nothing " +
      "this loop; rounds carry no machine observations beside your claims.",
    );
  }
  if (!configured.verificationConfigured) {
    warnings.push(
      "No enabled verification command is configured — machine command " +
      "evidence is unavailable this loop.",
    );
  }
  // v4.1.4: the workspace delta comes from the Git provider. Without it there
  // is no workspace evidence basis; other providers' facts remain visible but
  // produce no workspace delta. This is a fact statement, not a blocker.
  const providerNames = Array.isArray(policy.evidence.providers)
    ? policy.evidence.providers
    : [];
  if (!providerNames.includes("git")) {
    warnings.push(
      "The Git workspace evidence provider is not configured — no workspace " +
      "delta is observed this loop. Facts from other providers are recorded " +
      "and displayed only.",
    );
  }
  // v3.8.2 / v4.1.4: a configured command whose harness is named in
  // package.json. The entrypoint set for `npm test` is ["package.json"], so
  // the scripts and test files it runs are never in it: editing one changes
  // the workspace delta but not `entrypointChanged`. Stated as fact +
  // consequence — the operator owns the policy, so this never reads as an
  // instruction the Agent should carry out.
  for (const command of policy.evidence.commands) {
    if (command.enabled !== true) continue;
    if (!isPackageManagerCommand(command.executable)) continue;
    warnings.push(
      `Command "${command.name}" runs through a package manager — what it ` +
      "actually executes is named in package.json, so only package.json is " +
      "its entrypoint: a change to a script or test file it invokes appears " +
      "in the workspace delta, not as an entrypoint change.",
    );
  }
  if (observed) {
    const dead = observed.providers.filter(
      (provider) => provider.status === "unavailable" || provider.status === "error",
    );
    if (dead.length > 0) {
      warnings.push(
        `Evidence provider(s) unavailable: ${dead.map((p) => p.providerId).join(", ")}.`,
      );
    }
  }
  return warnings;
}

/** v3.8: The ONE capability derivation. Everything that speaks about
 *  capability — `RoundDriver.prepare()`, MCP start/resume/next/status, the
 *  capability warnings — reads this, so the surfaces cannot drift into
 *  different stories about what the runtime can observe.
 *
 *  `available` is provider-REGISTRY state (code, not policy): it is rendered
 *  and reported by `doctor`, never hashed. The hashed half stays
 *  `deriveConfiguredCapability(policy)` inside the canonical state. */
export function deriveEvidenceCapability(
  policy: LoopPolicy,
  observations: ReadonlyArray<MachineObservation> = [],
): EvidenceCapability {
  const configured = deriveConfiguredCapability(policy);
  const observed = deriveObservedCapability(observations, configured);
  const statusByProvider = new Map(
    observed.providers.map((provider) => [provider.providerId, provider.status] as const),
  );
  return {
    schemaVersion: 1,
    providers: configured.providers.map((provider) => ({
      providerId: provider.providerId,
      available: isProviderRegistered(provider.providerId),
      status: statusByProvider.get(provider.providerId) ?? null,
    })),
    commands: configured.commands.map((command) => ({
      commandId: command.commandId,
      enabled: command.enabled,
      phase: command.phase,
      configHash: command.configHash,
      ready: command.enabled && (command.phase === "after" || command.phase === "both"),
    })),
    verificationConfigured: configured.verificationConfigured,
    warnings: capabilityWarnings(configured, policy, observed),
  };
}

// ── EvidenceCollector ──────────────────────────────────────────────────────

/** An absent result is a broken collection, even for an optional command.
 * A real unavailable, failed or timed-out observation remains valid evidence. */
export function assertCommandCoverage(observations: readonly MachineObservation[]): void {
  for (const command of getPolicy().evidence.commands ?? []) {
    if (!command.enabled) continue;
    if (!observations.some(observation => observation.phase === "after" &&
        observation.kind === "command" && observation.providerId === "command:" + command.name &&
        observation.data.commandId === command.name && observation.data.required === command.required)) {
      throw new Error("Missing after observation for enabled command: " + command.name);
    }
  }
}

/** v3.8: The stand-in for a name in `policy.evidence.providers` that no
 *  registered factory answers. Configuring a provider is a factual claim that
 *  it observes something; when the runtime has no such provider the claim must
 *  still leave a record, so this one captures `unavailable` instead of the
 *  name vanishing from the round. Registration is code state (a `doctor`
 *  concern), so the observation is the only place the gap can legitimately
 *  appear in the Vault. */
function unregisteredProvider(name: string): EvidenceProvider {
  return {
    name,
    kind: "custom",
    capture(context?: EvidenceCaptureContext): MachineObservation {
      return syntheticObservation(
        name,
        "custom",
        context?.phase ?? "after",
        Date.now(),
        "unavailable",
        "provider is not registered in this runtime (see `loopforge doctor`)",
      );
    },
  };
}

/** v3.9.9: THE per-kind base observation schema table. Custom observations
 *  keep base 1; only their nested progress snapshot moved to inner 2. */
export function expectedObservationSchemaVersion(
  kind: "git" | "command" | "custom",
): 1 | 3 {
  return kind === "git" ? GIT_OBSERVATION_SCHEMA_VERSION : 1;
}

/** v3.8: Build the observation a failed capture resolves to. The status names
 *  the machine fact; `detail` explains it for the audit trail. */
function syntheticObservation(
  providerId: string,
  kind: MachineObservation["kind"],
  phase: "before" | "after",
  startedAt: number,
  status: ObservationStatus,
  detail: string,
): MachineObservation {
  return {
    // v3.9.1: a failed Git capture still carries the current Git observation
    // schema so the committed snapshot can be parsed; its non-observed status
    // is what tells consumers the boundary is unavailable. Every synthetic
    // observation goes through the ONE per-kind table.
    schemaVersion: expectedObservationSchemaVersion(kind),
    providerId,
    kind,
    phase,
    startedAt,
    finishedAt: Date.now(),
    status,
    files: [],
    data: { detail },
  } as MachineObservation;
}

/** v4.1.4: the ONE observation for a capture the collector had to end (it
 *  threw or returned nothing, the collector's deadline won, or the operation
 *  was cancelled). A command provider owns its observation shape, so the
 *  failure still names the command; every other kind gets the generic
 *  failure record. */
function failedCapture(
  provider: EvidenceProvider,
  phase: "before" | "after",
  startedAt: number,
  status: ObservationStatus,
  detail: string,
): MachineObservation {
  return provider instanceof CommandEvidenceProvider
    ? provider.failedObservation(phase, startedAt, status, detail)
    : syntheticObservation(
        provider.name, provider.kind, phase, startedAt, status, detail);
}

/** v4.0.1: the base observation-envelope judgment shared by the collector's
 *  parser and the legacy report. Custom `data` is opaque provider display
 *  data; an old `progress` key is ignored rather than rejected. */
export interface ObservationVersionIssue {
  envelope: "observation";
  schemaVersion: number;
  reason: "schema" | "malformed";
}

export function observationVersionIssue(
  kind: unknown,
  schemaVersion: unknown,
  data: unknown,
  _status?: unknown,
): ObservationVersionIssue | null {
  if (kind !== "git" && kind !== "command" && kind !== "custom") {
    return {
      envelope: "observation",
      schemaVersion: typeof schemaVersion === "number" ? schemaVersion : -1,
      reason: "schema",
    };
  }
  if (!isRecord(data)) {
    return {
      envelope: "observation",
      schemaVersion: typeof schemaVersion === "number" ? schemaVersion : -1,
      reason: "malformed",
    };
  }
  const expected = expectedObservationSchemaVersion(kind);
  if (schemaVersion !== expected) {
    return {
      envelope: "observation",
      schemaVersion: typeof schemaVersion === "number" ? schemaVersion : -1,
      reason: "schema",
    };
  }
  return null;
}

/** Collects observations from all configured providers (always async).
 *
 * v3.8: every configured provider produces exactly one observation per
 * collection. A provider that returns null, throws, times out, or is aborted
 * yields an observation with `unavailable` / `error` / `timeout` / `aborted`
 * — the round's factual record keeps the gap instead of hiding it. */
export class EvidenceCollector {
  constructor(private providers: EvidenceProvider[]) {}

  /** Build the collector described by loop_policy.json. Every configured name
   *  yields exactly one provider, in configuration order: a name with no
   *  registered factory gets `unregisteredProvider`, which records
   *  `unavailable` rather than letting a configured provider vanish without a
   *  trace. */
  static fromProviderNames(providerNames: string[]): EvidenceCollector {
    const providers: EvidenceProvider[] = providerNames
      .map((name) => providerFactories.get(name)?.() ?? unregisteredProvider(name));
    return new EvidenceCollector(providers);
  }

  /** Build built-ins and explicitly configured command providers. */
  static fromPolicy(): EvidenceCollector {
    const policy = getPolicy().evidence;
    const providerNames = Array.isArray(policy.providers)
      ? policy.providers.filter((name): name is string => typeof name === "string")
      : [];
    const providers = EvidenceCollector.fromProviderNames(providerNames).providers;
    const commands = Array.isArray(policy.commands) ? policy.commands : [];
    for (const command of commands) {
      if (command?.enabled === true) providers.push(new CommandEvidenceProvider(command));
    }
    return new EvidenceCollector(providers);
  }

  /** Capture all providers with a phase barrier: before = Git boundary first,
   *  then commands/custom; after = commands/custom first, then Git. The
   *  returned array still follows provider declaration order. */
  async collectAsync(options: EvidenceCollectOptions = {}): Promise<MachineObservation[]> {
    const timeoutMs = options.timeoutMs ?? getPolicy().evidence.timeout_ms;
    const phase = options.phase ?? "after";
    if (options.signal?.aborted) {
      // Cancelled before any provider starts: report the gap explicitly and
      // let the caller's guard refuse the write. No provider side effects.
      return this.providers.map((provider) => failedCapture(
        provider, phase, Date.now(), "aborted",
        "the operation was cancelled before evidence collection",
      ));
    }
    const indices = this.providers.map((_, index) => index);
    const git = indices.filter((index) => this.providers[index]!.kind === "git");
    const other = indices.filter((index) => this.providers[index]!.kind !== "git");
    const groups = phase === "before" ? [git, other] : [other, git];
    const results: Array<MachineObservation | undefined> = new Array(this.providers.length);
    for (const group of groups) {
      await Promise.all(group.map(async (index) => {
        results[index] = await this.captureProvider(
          this.providers[index]!, options, phase, timeoutMs);
      }));
      if (phase === "after" && group === other &&
          results.some((observation) =>
            observation?.status === "timeout" || observation?.status === "aborted")) {
        for (const index of git) {
          const provider = this.providers[index]!;
          const reason = "after evidence did not settle; Git boundary was skipped";
          results[index] = syntheticObservation(
            provider.name, provider.kind, phase, Date.now(), "aborted", reason,
          );
          policyMetrics.recordEvidence(
            provider.name, "unavailable", 0, options.loopId, "aborted",
          );
        }
        break;
      }
    }
    return results.map((observation, index) => observation ?? failedCapture(
      this.providers[index]!,
      phase,
      Date.now(),
      "unavailable",
      "provider reported no observation",
    ));
  }

  private async captureProvider(
    provider: EvidenceProvider,
    options: EvidenceCollectOptions,
    phase: "before" | "after",
    timeoutMs: number,
  ): Promise<MachineObservation> {
    const startedAt = Date.now();
    const controller = new AbortController();
    const external = options.signal;
    const onExternalAbort = (): void => {
      controller.abort(external?.reason);
    };
    if (external) {
      if (external.aborted) controller.abort(external.reason);
      else external.addEventListener("abort", onExternalAbort, { once: true });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const capture = Promise.resolve(provider.capture({
        signal: controller.signal,
        timeoutMs,
        ...(options.verificationScope ? { verificationScope: options.verificationScope } : {}),
        ...(options.loopId !== undefined ? { loopId: options.loopId } : {}),
        phase,
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.materializer
          ? { materializer: options.materializer }
          : {}),
        ...(options.boundarySink
          ? { boundarySink: options.boundarySink }
          : {}),
        ...(options.maxPaths !== undefined
          ? { maxPaths: options.maxPaths }
          : {}),
        ...(options.boundaryStore
          ? { boundaryStore: options.boundaryStore }
          : {}),
        ...(options.entrypointTrust
          ? { entrypointTrust: options.entrypointTrust }
          : {}),
      }));
      const observation = timeoutMs > 0
        ? await Promise.race([
            capture,
            new Promise<MachineObservation | null>((resolveRace) => {
              timer = setTimeout(() => {
                timedOut = true;
                controller.abort(new Error(`Evidence provider timed out after ${timeoutMs}ms`));
                resolveRace(null);
              }, timeoutMs);
            }),
          ])
        : await capture;

      if (timedOut) {
        policyMetrics.recordEvidence(provider.name, "timeout", Date.now() - startedAt, options.loopId);
        logEvent("evidence_provider_timeout", { provider: provider.name, timeoutMs });
        return failedCapture(
          provider, phase, startedAt, "timeout",
          `provider exceeded ${timeoutMs}ms`,
        );
      }
      if (!observation) {
        policyMetrics.recordEvidence(provider.name, "unavailable", Date.now() - startedAt, options.loopId);
        return failedCapture(
          provider, phase, startedAt, "unavailable",
          "provider reported no observation",
        );
      }
      policyMetrics.recordEvidence(
        provider.name,
        observation.status === "timeout" ? "timeout" : "available",
        Date.now() - startedAt,
        options.loopId,
        observation.status,
      );
      return observation;
    } catch (error) {
      policyMetrics.recordEvidence(provider.name, "failure", Date.now() - startedAt, options.loopId);
      logEvent("evidence_provider_error", { provider: provider.name, error: String(error) });
      return failedCapture(
        provider, phase, startedAt, "error", String(error),
      );
    } finally {
      if (timer) clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    }
  }
}

function commandCwd(configured: string | undefined, workspace: string): string {
  // v3.3.1: delegated to the shared containment check (workspace.ts) — the
  // command execution boundary must use the same double check as every
  // other workspace path, not a private copy. The cwd must additionally be
  // an existing directory (commands spawn inside it).
  const actual = containInWorkspace(workspace, configured ?? ".");
  if (!statSync(actual).isDirectory()) {
    throw new Error("command cwd resolves outside the workspace");
  }
  return actual;
}

/** v3.3: Resolve the workspace files a verification command depends on.
 *  Candidates: every arg that resolves to an existing file inside the
 *  workspace, a path-shaped executable (e.g. "./scripts/verify.mjs"), and
 *  package.json (npm test / script indirection). Directories and non-workspace
 *  paths are skipped. Returns forward-slash paths (git convention) so the
 *  gate can intersect them with the round's git diff. Empty result = the
 *  command's entrypoint cannot be observed (external command) — fail open. */
/** Package-manager executables, whose own configuration IS the command's
 *  harness: `npm test` runs whatever `scripts.test` names, so an edit there
 *  changes what the machine will execute. Any other command's harness is what
 *  its own command line names. */
const PACKAGE_MANAGER_EXECUTABLES = new Set([
  "npm", "npm.cmd", "npm.exe",
  "npx", "npx.cmd", "npx.exe",
  "pnpm", "pnpm.cmd", "yarn", "yarn.cmd", "yarnpkg",
  "bun", "bunx",
]);

function isPackageManagerCommand(executable: string): boolean {
  const base = executable.split(/[\\/]/).pop() ?? executable;
  return PACKAGE_MANAGER_EXECUTABLES.has(base.trim().toLowerCase());
}

/** v4.1.0: workspace files the runtime's launch resolution will execute in
 *  ADDITION to the configured command line (Windows npm/npx → Node CLI). The
 *  runtime and the trust baseline share this one resolution, so a workspace CLI
 *  cannot be trusted at one layer and invisible at the other. Files outside the
 *  workspace are not entrypoint facts. */
function resolvedLaunchPrefix(
  executable: string,
  cwd: string,
  workspace: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const launch = resolveCommandLaunch(executable, {
    cwd,
    env: process.env,
    platform,
  });
  const inside: string[] = [];
  for (const file of launch.runtimeArgsPrefix ?? []) {
    try {
      containInWorkspace(workspace, file);
      inside.push(file);
    } catch {
      // A global CLI is outside the workspace and cannot be tampered with by
      // the round; it is not an entrypoint fact.
    }
  }
  return inside;
}

/** The candidate workspace paths a command's execution depends on: the script
 *  it names on its own command line, plus package.json when a package manager
 *  is what runs it. Whether each candidate EXISTS is the caller's question —
 *  `resolveEntrypointFiles` keeps only the ones that do, while
 *  `captureEntrypointTrust` must also record the absent ones. */
function entrypointCandidates(
  executable: string,
  args: string[],
  /** v4.1.0: files the runtime will actually launch, resolved by the SAME
   *  `resolveCommandLaunch` used at spawn time (Windows npm/npx shims resolve
   *  to their Node CLI). They are candidates like any other entrypoint: only
   *  files inside the workspace are recorded. */
  launchPrefix: ReadonlyArray<string> = [],
): string[] {
  const candidates = [...launchPrefix, ...args];
  if (executable.includes("/") || executable.includes("\\")) {
    candidates.unshift(executable);
  }
  // v3.8.1: `package.json` is a candidate only for a package-manager
  // invocation, which is the only case where it defines what runs. Adding it
  // unconditionally made EVERY command's entrypoint set include it, so a round
  // that touched package.json — for any reason at all, with any command — was
  // reported as "the verification entrypoint changed" and rejected, however
  // unrelated the file was to what actually executed.
  if (isPackageManagerCommand(executable)) candidates.push("package.json");
  return candidates;
}

/** v3.8.3: The content fingerprint of one workspace file — `"<mode>:<sha256>"`,
 *  or the `"missing"` sentinel when it cannot be read. ONE definition, shared
 *  by the git provider's per-file map and the entrypoint trust baseline, so a
 *  value captured at round start is literally comparable to one captured later
 *  (and to a value inside a git observation). */
function fileFingerprint(absolutePath: string): string {
  try {
    const stat = statSync(absolutePath);
    const hash = createHash("sha256").update(readFileSync(absolutePath)).digest("hex");
    return `${stat.mode}:${hash}`;
  } catch {
    // Deleted files are evidence too. A stable sentinel lets the diff
    // distinguish deleted/restored transitions across a round.
    return "missing";
  }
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
export function captureEntrypointTrust(
  policy: LoopPolicy,
  workspace = process.cwd(),
  /** Test/portability seam; the runtime always uses the host platform. */
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const trust: Record<string, string> = {};
  const commands = Array.isArray(policy.evidence?.commands) ? policy.evidence.commands : [];
  for (const raw of commands) {
    // The ONE normalization the provider runs with: an entry that omits
    // `phase` still runs after the round, so it must have a baseline too.
    const command = normalizeCommandConfig(raw);
    if (!command.enabled) continue;
    if (command.phase !== "after" && command.phase !== "both") continue;
    if (!command.executable) continue;
    const cwd = command.cwd ? resolve(workspace, command.cwd) : workspace;
    const launchPrefix = resolvedLaunchPrefix(
      command.executable, cwd, workspace, platform);
    for (const candidate of entrypointCandidates(
      command.executable, command.args, launchPrefix)) {
      try {
        const actual = containInWorkspace(workspace, resolve(cwd, candidate));
        const rel = relative(realpathSync(workspace), actual).split(sep).join("/");
        if (trust[rel] === undefined) trust[rel] = fileFingerprint(actual);
      } catch {
        // Outside the workspace or unresolvable — not an entrypoint fact.
      }
    }
  }
  return trust;
}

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
export function driftedEntrypoints(
  trust: Record<string, string> | undefined,
  workspace = process.cwd(),
): EntrypointDrift[] {
  if (!trust) return [];
  const drifted: EntrypointDrift[] = [];
  for (const [file, trusted] of Object.entries(trust)) {
    let current: string;
    try {
      current = fileFingerprint(containInWorkspace(workspace, resolve(workspace, file)));
    } catch {
      current = "missing";
    }
    if (current !== trusted) {
      drifted.push({ file, roundStart: trusted === "missing" ? "absent" : "present" });
    }
  }
  return drifted.sort((a, b) => a.file.localeCompare(b.file));
}

/** v4.0.9: the info-only inter-round workspace drift fact.
 *
 *  It compares the previous committed round's after Git boundary with this
 *  round's before Git boundary. It never feeds a gate, acceptance or
 *  success; an unobservable side stays `unknown`, never an empty change set. */
export const INTER_ROUND_DRIFT_CAP = 50;

function gitFingerprints(
  observations: ReadonlyArray<MachineObservation> | null | undefined,
): Map<string, Record<string, string>> | null {
  if (!observations) return null;
  const byProvider = new Map<string, Record<string, string>>();
  for (const observation of observations) {
    if (observation.kind !== "git") continue;
    if (observation.status !== "observed") return null;
    const fingerprints = observation.data.fingerprints;
    if (!isRecord(fingerprints)) return null;
    const values: Record<string, string> = {};
    for (const [path, fingerprint] of Object.entries(fingerprints)) {
      if (typeof fingerprint !== "string") return null;
      values[path] = fingerprint;
    }
    byProvider.set(observation.providerId, values);
  }
  return byProvider.size > 0 ? byProvider : null;
}

export function deriveInterRoundDrift(input: {
  previousRound: number | null;
  previousAfter: ReadonlyArray<MachineObservation> | null | undefined;
  currentBefore: ReadonlyArray<MachineObservation> | null | undefined;
  restore: boolean;
  gitConfigured: boolean;
}): import("./protocol.js").InterRoundDrift {
  if (input.restore) {
    return { status: "not_applicable", reason: "recovery_baseline" };
  }
  if (input.previousRound === null) {
    return { status: "not_applicable", reason: "first_round" };
  }
  const previous = gitFingerprints(input.previousAfter);
  const current = gitFingerprints(input.currentBefore);
  if (previous === null && current === null) {
    return input.gitConfigured
      ? { status: "unknown", reason: "previous_after_missing" }
      : { status: "not_applicable", reason: "git_not_observed" };
  }
  if (previous === null) return { status: "unknown", reason: "previous_after_missing" };
  if (current === null) return { status: "unknown", reason: "current_before_missing" };
  const changed = new Set<string>();
  for (const providerId of new Set([...previous.keys(), ...current.keys()])) {
    const before = previous.get(providerId);
    const after = current.get(providerId);
    if (!before || !after) return { status: "unknown", reason: "boundary_unknown" };
    for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (before[path] !== after[path]) changed.add(path);
    }
  }
  const changedFiles = [...changed].sort();
  return {
    status: "observed",
    previousRound: input.previousRound,
    changedFiles: changedFiles.slice(0, INTER_ROUND_DRIFT_CAP),
    changedFileCount: changedFiles.length,
  };
}

/** The workspace files a command's execution depends on, resolved
 *  statically: the script it names on its own command line, plus package.json
 *  when a package manager is what runs it. Exported for the pure-function
 *  test — spawning a real package manager is not portable (a bare `npm`
 *  cannot be spawned without a shell, and the runtime uses `shell: false`). */
export function resolveEntrypointFiles(
  executable: string,
  args: string[],
  cwd: string,
  workspace = process.cwd(),
  /** Test/portability seam; the runtime always uses the host platform. */
  platform: NodeJS.Platform = process.platform,
  /** v4.1.4: the trusted round-start fingerprints (`captureEntrypointTrust`).
   *  A candidate that is absent NOW but was present when the round started
   *  was deleted during the round. It stays in the set, so the posture
   *  reports the deletion as `entrypointChanged: true` instead of dropping
   *  the file and reading "unchanged" (or "unknown") from what remains. */
  roundStartTrust?: Readonly<Record<string, string>>,
): string[] {
  // v3.3.1: entrypoint containment uses the shared workspace check.
  const workspaceRoot = resolve(workspace);
  const found: string[] = [];
  const launchPrefix = resolvedLaunchPrefix(executable, cwd, workspaceRoot, platform);
  for (const candidate of entrypointCandidates(executable, args, launchPrefix)) {
    let rel: string;
    let present: boolean;
    try {
      const actual = containInWorkspace(workspaceRoot, resolve(cwd, candidate));
      rel = relative(realpathSync(workspaceRoot), actual).split(sep).join("/");
      try {
        if (statSync(actual).isDirectory()) continue;
        present = true;
      } catch {
        present = false;
      }
    } catch {
      // Outside the workspace — never an entrypoint candidate.
      continue;
    }
    const trusted = roundStartTrust?.[rel];
    const presentAtRoundStart = trusted !== undefined && trusted !== "missing";
    // Absent now and at round start: an argument, not a file it depends on.
    if (!present && !presentAtRoundStart) continue;
    if (!found.includes(rel)) found.push(rel);
  }
  return found;
}

/** Explicit, shell-free verification command. Disabled unless configured. */
export class CommandEvidenceProvider implements EvidenceProvider {
  readonly name: string;
  readonly kind = "command" as const;
  private readonly config: CommandEvidencePolicy;
  private readonly configHash: string;

  constructor(config: CommandEvidencePolicy) {
    // v4.1.1: the ONE normalization. The policy's hashed capability, command
    // lookup and execution read the same shape, so a policy entry that
    // omits an optional key cannot hash differently from the config this
    // provider actually runs.
    this.config = normalizeCommandConfig(config);
    this.configHash = commandConfigHash(this.config);
    this.name = `command:${this.config.name}`;
  }

  capture(context?: EvidenceCaptureContext): Promise<CommandObservation | null> {
    const phase = context?.phase ?? "after";
    if (phase === "before" && this.config.phase === "after") {
      return Promise.resolve(null);
    }
    const startedAt = Date.now();
    const cap = Math.max(0, this.config.max_output_chars);
    const timeoutMs = Math.max(
      1,
      Math.min(this.config.timeout_ms, context?.timeoutMs || this.config.timeout_ms),
    );
    let cwd: string;
    if (!this.config.executable) {
      return Promise.resolve(this.observation(
        phase, "error", null, null, "", "", false, 0, [], "command executable is empty",
      ));
    }
    try {
      cwd = commandCwd(this.config.cwd, context?.cwd ?? process.cwd());
    } catch (error) {
      return Promise.resolve(this.observation(
        phase, "error", null, null, "", "", false, Date.now() - startedAt, [], String(error),
      ));
    }
    // The workspace entrypoint files of this command for the posture's
    // `entrypointChanged` fact. With the round-start baseline, an entrypoint
    // deleted during the round stays in the set (v4.1.4).
    const entrypointFiles = resolveEntrypointFiles(
      this.config.executable,
      this.config.args,
      cwd,
      context?.cwd ?? process.cwd(),
      process.platform,
      context?.entrypointTrust,
    );

    let executable = this.config.executable;
    let args = this.config.args;
    if (process.platform === "win32") {
      const launch = resolveCommandLaunch(this.config.executable, {
        cwd,
        env: process.env,
        platform: process.platform,
      });
      if (!launch.launchable) {
        const status = launch.reason === "not_found" ? "unavailable" : "error";
        return Promise.resolve(this.observation(
          phase, status, null, null, "", "", false, Date.now() - startedAt,
          entrypointFiles,
          launch.reason === "not_found" ? "ENOENT" :
            launch.reason ?? "command is not launchable",
        ));
      }
      executable = launch.runtimeExecutable ?? launch.resolvedPath ?? executable;
      args = [...(launch.runtimeArgsPrefix ?? []), ...this.config.args];
    }

    return new Promise((resolveCapture) => {
      // v3.8: the FULL streams are hashed; the retained excerpt is capped.
      const stdoutHash = createHash("sha256");
      const stderrHash = createHash("sha256");
      let stdout = "";
      let stderr = "";
      let truncated = false;
      let retained = 0;
      let settled = false;
      const append = (current: string, chunk: unknown): string => {
        const text = String(chunk);
        if (text.length === 0) return current;
        if (retained >= cap) {
          truncated = true;
          return current;
        }
        const remaining = cap - retained;
        if (text.length > remaining) truncated = true;
        const accepted = text.slice(0, remaining);
        retained += accepted.length;
        return current + accepted;
      };
      // Repeating an interrupted attempt can execute the same command
      // again. Give it a stable namespace for scratch work, never a cached
      // observation. Do not inherit a parent verification's identity.
      const env = { ...process.env };
      for (const name of Object.keys(env)) {
        if (name.toUpperCase() === "LOOPFORGE_VERIFICATION_KEY") delete env[name];
      }
      const scope = context?.verificationScope;
      if (scope && context?.loopId) {
        env.LOOPFORGE_VERIFICATION_KEY = createHash("sha256").update(JSON.stringify([
          context.loopId, scope.branchId, scope.round, scope.attempt, phase, this.configHash,
        ])).digest("hex");
      }
      const child = spawn(executable, args, {
        env,
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (
        status: ObservationStatus,
        exitCode: number | null,
        signal: string | null,
        failureDetail?: string,
      ): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        context?.signal.removeEventListener("abort", abort);
        resolveCapture(this.observation(
          phase,
          status,
          exitCode,
          signal,
          stdout,
          stderr,
          truncated,
          Date.now() - startedAt,
          entrypointFiles,
          failureDetail,
          stdoutHash.digest("hex"),
          stderrHash.digest("hex"),
        ));
      };
      const abort = (): void => {
        child.kill();
        finish("aborted", null, null, "aborted by the collector deadline");
      };
      child.stdout.on("data", (chunk) => {
        if (settled) return;
        stdoutHash.update(chunk);
        stdout = append(stdout, chunk);
      });
      child.stderr.on("data", (chunk) => {
        if (settled) return;
        stderrHash.update(chunk);
        stderr = append(stderr, chunk);
      });
      child.once("error", (error: NodeJS.ErrnoException) => {
        if (settled) return;
        stderrHash.update(error.message);
        stderr = append(stderr, error.message);
        finish(
          error.code === "ENOENT" ? "unavailable" : "error",
          null,
          null,
          error.code ?? error.message,
        );
      });
      child.once("close", (code, signal) => {
        const passed = code !== null && this.config.success_exit_codes.includes(code);
        finish(passed ? "passed" : "failed", code, signal);
      });
      timer = setTimeout(() => {
        child.kill();
        finish("timeout", null, null, `command exceeded ${timeoutMs}ms`);
      }, timeoutMs);
      timer.unref?.();
      if (context?.signal.aborted) abort();
      else context?.signal.addEventListener("abort", abort, { once: true });
    });
  }

  /** v4.1.4: the observation for a capture the collector ended instead of
   *  this provider (see `failedCapture`). It still names this command —
   *  `commandId`, `required`, argv and config hash — so the failure stays
   *  attributable: the posture lists it, and a required command that did not
   *  pass still contradicts a success claim. */
  failedObservation(
    phase: "before" | "after",
    startedAt: number,
    status: ObservationStatus,
    detail: string,
  ): CommandObservation {
    return this.observation(
      phase, status, null, null, "", "", false,
      Math.max(0, Date.now() - startedAt), [], detail,
    );
  }

  private observation(
    phase: "before" | "after",
    status: ObservationStatus,
    exitCode: number | null,
    signal: string | null,
    stdout: string,
    stderr: string,
    truncated: boolean,
    durationMs: number,
    entrypointFiles: string[],
    failureDetail?: string,
    stdoutSha256?: string,
    stderrSha256?: string,
  ): CommandObservation {
    const finishedAt = Date.now();
    return {
      schemaVersion: expectedObservationSchemaVersion("command"),
      providerId: this.name,
      kind: "command",
      phase,
      startedAt: finishedAt - durationMs,
      finishedAt,
      status,
      files: [],
      data: {
        commandId: this.config.name,
        argv: [this.config.executable, ...this.config.args],
        cwd: this.config.cwd ?? ".",
        configHash: this.configHash,
        required: this.config.required,
        exitCode,
        signal,
        durationMs,
        ...(failureDetail ? { failureDetail } : {}),
        stdoutSha256: stdoutSha256 ?? createHash("sha256").update(stdout).digest("hex"),
        stderrSha256: stderrSha256 ?? createHash("sha256").update(stderr).digest("hex"),
        stdoutExcerpt: stdout,
        stderrExcerpt: stderr,
        truncated,
        entrypointFiles,
      },
    };
  }
}

// The Git boundary capture/fingerprint implementation lives in
// git-boundary.ts (shared with workspace checkpoints).

// ── Built-in: GitEvidenceProvider ──────────────────────────────────────────

export class GitEvidenceProvider implements EvidenceProvider {
  readonly name = "git";
  readonly kind = "git" as const;

  async capture(context?: EvidenceCaptureContext): Promise<MachineObservation | null> {
    const workspace = context?.cwd ?? process.cwd();
    const phase = context?.phase ?? "after";
    const startedAt = Date.now();
    // The collector already races providers, but a library caller has no
    // such guard. Enforce the same budget here: abort the child commands and
    // the hashing loop, and report a TIMEOUT rather than a partial boundary.
    const controller = new AbortController();
    const external = context?.signal;
    let timedOut = false;
    const onExternalAbort = (): void => controller.abort(external?.reason);
    if (external?.aborted) controller.abort(external.reason);
    else external?.addEventListener("abort", onExternalAbort, { once: true });
    const budget = context?.timeoutMs ?? 0;
    const timer = budget > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort(new Error("boundary capture timed out"));
        }, budget)
      : undefined;

    try {
      const result = await captureBoundary({
        cwd: workspace,
        signal: controller.signal,
        ...(context?.timeoutMs !== undefined ? { timeoutMs: context.timeoutMs } : {}),
        exclude: runtimeWorkspacePaths(workspace).exclude,
        ...(context?.materializer ? { materializer: context.materializer } : {}),
        ...(context?.maxPaths !== undefined ? { maxPaths: context.maxPaths } : {}),
      });
      if (timedOut) {
        return syntheticObservation(
          this.name,
          this.kind,
          phase,
          startedAt,
          "timeout",
          `boundary capture exceeded ${budget}ms`,
        );
      }
      if (!result.ok) {
        return syntheticObservation(
          this.name,
          this.kind,
          phase,
          startedAt,
          result.status,
          result.detail,
        );
      }
      const boundary = result.boundary;
      context?.boundarySink?.(boundary);
      // v4.1.0: the object is written BEFORE the observation that references
      // it. A store failure is a non-observed fact, not an inline fallback.
      let boundaryHash: string | undefined;
      if (context?.boundaryStore) {
        try {
          boundaryHash = context.boundaryStore.put(boundaryObjectFromCapture({
            ...(boundary.head ? { head: boundary.head } : {}),
            fingerprints: boundary.fingerprints,
          }));
        } catch (error) {
          return syntheticObservation(
            this.name,
            this.kind,
            phase,
            startedAt,
            "unavailable",
            `workspace boundary object could not be stored: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      return {
        schemaVersion: expectedObservationSchemaVersion("git"),
        providerId: "git",
        kind: "git",
        phase,
        startedAt,
        finishedAt: Date.now(),
        status: "observed",
        // `files` is the dirty display list; the complete boundary lives in
        // data.fingerprints and the round delta is derived from it.
        files: [...boundary.dirty],
        data: {
          dirty: [...boundary.dirty],
          fingerprints: boundary.fingerprints,
          ...(boundary.head ? { head: boundary.head } : {}),
          coverage: "tracked_and_non_ignored_untracked",
          ...(boundaryHash ? { boundaryHash } : {}),
        },
      };
    } catch (error) {
      const status = timedOut
        ? "timeout" as const
        : error instanceof GitCaptureFailure
          ? error.status
          : "error";
      return syntheticObservation(
        this.name,
        this.kind,
        phase,
        startedAt,
        status,
        String(error instanceof Error ? error.message : error),
      );
    } finally {
      if (timer) clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    }
  }
}

registerEvidenceProvider("git", () => new GitEvidenceProvider());

// ── Utility ────────────────────────────────────────────────────────────────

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

/** The Git fact descriptor is derived from the PERSISTED observation, not from
 *  a code constant: the scope is the boundary coverage the observation
 *  declared and the version is its schema version, so a historical
 *  observation with different evidence semantics naturally stops matching the
 *  rule instead of being retroactively rewritten by future code. */
function gitProgressCoverage(
  observation: MachineObservation | null,
): ProgressCoverage {
  if (observation?.kind === "git") {
    const scope = typeof observation.data.coverage === "string" &&
        observation.data.coverage.length > 0
      ? observation.data.coverage
      : GIT_WORKSPACE_COVERAGE.scope;
    const version = Number.isInteger(observation.schemaVersion) &&
        observation.schemaVersion >= 1
      ? observation.schemaVersion
      : GIT_WORKSPACE_COVERAGE.version;
    return {
      domain: GIT_WORKSPACE_COVERAGE.domain,
      object: GIT_WORKSPACE_COVERAGE.object,
      scope,
      version,
    };
  }
  return { ...GIT_WORKSPACE_COVERAGE };
}

function deltaProgressFact(
  observation: MachineObservation,
  beforeObservation: MachineObservation | null,
  afterObservation: MachineObservation | null,
  changedFiles: string[] | null,
  ambiguous: boolean,
): ObservationProgress | null {
  if (observation.kind === "git") {
    const coverage = gitProgressCoverage(afterObservation ?? beforeObservation);
    const observable = !ambiguous &&
      beforeObservation?.kind === "git" &&
      afterObservation?.kind === "git" &&
      beforeObservation.status === "observed" &&
      afterObservation.status === "observed" &&
      changedFiles !== null;
    if (!observable) {
      return {
        kind: "git",
        coverage,
        state: "unknown",
        complete: false,
        detail: "the Git boundary pair is not comparable",
      };
    }
    const signal = gitMotionSignal({
      changedFiles,
      headBefore: observedGitHead(beforeObservation),
      headAfter: observedGitHead(afterObservation),
    });
    if (signal === null) {
      return {
        kind: "git",
        coverage,
        state: "unknown",
        complete: true,
        detail: "the Git change set is known but HEAD movement is not comparable",
      };
    }
    return {
      kind: "git",
      coverage,
      state: signal ? "changed" : "unchanged",
      complete: true,
    };
  }

  // Custom observations are reports. They carry no progress fact, so they can
  // never influence stall or a context boundary.
  return null;
}

/** Stable display key for a coverage descriptor — derived only, never
 *  persisted, never used as an identity substitute for exact comparison. */
export function coverageKey(coverage: ProgressCoverage): string {
  return `${coverage.domain}/${coverage.object}/${coverage.scope}@${coverage.version}`;
}

/** The Git change set for a round, with applicability kept distinct from
 *  observability: no Git provider is `not_applicable`; a Git provider whose
 *  boundary cannot be compared is `unknown` (never an empty set). */
export type GitDeltaState =
  | { state: "not_applicable" }
  | { state: "unknown" }
  | { state: "observed"; changedFiles: ReadonlySet<string> };

const DELTA_KIND_ORDER: Record<MachineObservation["kind"], number> = {
  git: 0,
  command: 1,
  custom: 2,
};

function deltaKey(observation: MachineObservation): string {
  return `${observation.kind}\u0000${observation.providerId}`;
}

function snapshotFingerprints(
  observation: MachineObservation,
): Record<string, string> | null {
  if (observation.kind !== "git") return null;
  const value = observation.data.fingerprints;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  // A partial map cannot produce a sound diff: an unsupported value could be
  // the one real change. Unknown is null, never a filtered subset.
  if (!entries.every(([, fingerprint]) => typeof fingerprint === "string")) {
    return null;
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

function diffFingerprints(
  before: Record<string, string>,
  after: Record<string, string>,
): string[] {
  const candidates = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...candidates]
    .filter((file) => before[file] !== after[file])
    .sort();
}

/** The ONE before→after derivation. Delta entries are one per
 *  kind+providerId in the union of both collections, in deterministic order.
 *  Missing sides and duplicate keys are explicit; they never masquerade as an
 *  observed no-change. */
export function deriveObservationDeltas(
  before: readonly MachineObservation[],
  after: readonly MachineObservation[],
): ObservationDelta[] {
  const beforeByKey = new Map<string, MachineObservation[]>();
  const afterByKey = new Map<string, MachineObservation[]>();
  for (const observation of before) {
    const key = deltaKey(observation);
    const bucket = beforeByKey.get(key);
    if (bucket) bucket.push(observation);
    else beforeByKey.set(key, [observation]);
  }
  for (const observation of after) {
    const key = deltaKey(observation);
    const bucket = afterByKey.get(key);
    if (bucket) bucket.push(observation);
    else afterByKey.set(key, [observation]);
  }

  const keys = [...new Set([...beforeByKey.keys(), ...afterByKey.keys()])];
  const deltas = keys.map((key): ObservationDelta => {
    const beforeList = beforeByKey.get(key) ?? [];
    const afterList = afterByKey.get(key) ?? [];
    const beforeObservation = beforeList[0] ?? null;
    const afterObservation = afterList[0] ?? null;
    const observation = afterObservation ?? beforeObservation!;
    const ambiguous = beforeList.length > 1 || afterList.length > 1;

    let changedFiles: string[] | null = null;
    if (!ambiguous &&
        observation.kind === "git" &&
        beforeObservation?.kind === "git" &&
        afterObservation?.kind === "git" &&
        beforeObservation.status === "observed" &&
        afterObservation.status === "observed") {
      // v4.1.0: equal content addresses mean the same boundary — zero object
      // reads are needed to know the change set is empty.
      const beforeHash = beforeObservation.data.boundaryHash;
      const afterHash = afterObservation.data.boundaryHash;
      if (typeof beforeHash === "string" && typeof afterHash === "string" &&
          beforeHash === afterHash) {
        changedFiles = [];
      } else {
        const beforeFingerprints = snapshotFingerprints(beforeObservation);
        const afterFingerprints = snapshotFingerprints(afterObservation);
        if (beforeFingerprints && afterFingerprints) {
          changedFiles = diffFingerprints(beforeFingerprints, afterFingerprints);
        }
      }
    }

    return {
      providerId: observation.providerId,
      kind: observation.kind,
      before: beforeObservation,
      after: afterObservation,
      changedFiles,
      progress: deltaProgressFact(
        observation,
        beforeObservation,
        afterObservation,
        changedFiles,
        ambiguous,
      ),
    };
  });

  return deltas.sort((left, right) =>
    DELTA_KIND_ORDER[left.kind] - DELTA_KIND_ORDER[right.kind] ||
    left.providerId.localeCompare(right.providerId));
}

/** Resolve the round's Git change state once. No Git provider =
 *  not_applicable; any Git delta with an unknown change set = unknown; else
 *  the union of every observed Git change set. */
export function gitDeltaState(
  deltas: readonly ObservationDelta[],
): GitDeltaState {
  const git = deltas.filter((delta) => delta.kind === "git");
  if (git.length === 0) return { state: "not_applicable" };
  if (git.some((delta) => delta.changedFiles === null)) return { state: "unknown" };
  const changedFiles = new Set<string>();
  for (const delta of git) {
    for (const file of delta.changedFiles!) changedFiles.add(file);
  }
  return { state: "observed", changedFiles };
}

/** The after-phase observations referenced by a delta collection. */
export function afterObservations(
  deltas: readonly ObservationDelta[],
): MachineObservation[] {
  return deltas
    .map((delta) => delta.after)
    .filter((observation): observation is MachineObservation => observation !== null);
}
