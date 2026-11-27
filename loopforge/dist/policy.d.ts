/** Externalized LoopForge runtime policy. */
import type { ConfiguredCapability } from "./protocol.js";
export interface EnginePolicy {
    /** v3.9.7: the ONE progress-stall window, in contiguous committed rounds.
     *  A stall verdict requires both this window and the in-flight round to be
     *  `unchanged`; unknown/not_applicable never stalls. Default: 3. */
    stall_lookback_rounds: number;
    max_rounds: number;
    /** v2.7: When true, enforcement rules that would terminate (R4 2nd strike,
     *  R5 flatline, R6 max rejections) instead issue one final escalated
     *  rejection with a "Seek Human Guidance" notice before terminating.
     *  This gives the agent one extra chance to course-correct with human
     *  input rather than being terminated immediately. Default: true. */
    enforcement_escalation_enabled: boolean;
    /** v3.9.6: allow the Agent to submit a top-level recovery request. Default:
     *  true. */
    agent_recovery_enabled: boolean;
    /** v3.9.7: when true, discoveries from committed skipped rounds are
     *  preserved through the committed rollback directive and merged into the
     *  redo's active constraints. Discoveries from the rejected trigger attempt
     *  are never included. Default: true. */
    recovery_preserve_discoveries: boolean;
    /** v3.8: How many consecutive committed rounds may claim contract items
     *  met without any machine verification progress before the enforcement
     *  gate rejects, then terminates as `incomplete`. The counter is derived
     *  from committed rounds plus the in-flight round — agent self-reports and
     *  git motion never reset it; only a newly verified item (or a passing
     *  bound command) does. Default: 3. Set to 0 to disable. */
    unverified_claim_streak_limit: number;
}
/** Levels control state density only; reasoning strategy belongs to the Agent. */
export interface PromptPolicy {
    l0_max_chars: number;
    l1_max_chars: number;
    l2_max_chars: number;
}
export interface BackendPolicy {
    /** Root for typed per-loop documents. */
    root_dir: string;
}
export interface EvolutionPolicy {
    max_discovered_constraints_per_round: number;
    /** v3.9.4: initial criteria accepted by `loopforge_start`. Extras are
     *  dropped with a warning; there is no silent truncation anywhere in the
     *  active constraint set. */
    max_start_criteria: number;
    /** v3.7.1: Max ACTIVE sub-goals (pending/in_progress/blocked) shown in
     *  prompts and the state file. done/canceled never render as items —
     *  they survive in the vault, replay, and counts. */
    max_active_subgoals: number;
}
/** Human-readable derived state view. JSON LoopStore documents remain truth. */
export interface StateFilePolicy {
    enabled: boolean;
    directory: string;
}
export interface EvidencePolicy {
    providers: string[];
    timeout_ms: number;
    commands: CommandEvidencePolicy[];
}
export interface CommandEvidencePolicy {
    name: string;
    enabled: boolean;
    executable: string;
    args: string[];
    cwd?: string;
    phase: "after" | "both";
    required: boolean;
    timeout_ms: number;
    max_output_chars: number;
    success_exit_codes: number[];
}
export interface McpPolicy {
    session_lease_ms: number;
    session_lease_renew_interval_ms: number;
}
/** v2.12/v3.7.1: User/Agent gate governance. The gate is an OPT-IN
 *  blocking layer. When disabled (the default): the two gate tools are
 *  hidden from tools/list, direct calls return gate_disabled, and rounds
 *  citing gate_ids are not checked. When enabled: loopforge_gate_check is
 *  a structured preflight; high-risk actions persist a gate_opened record
 *  and a round that cites an unapproved gate is rejected. */
export interface GatePolicy {
    enabled: boolean;
}
/** v3.8.1: the policy schema version. A policy file that does not declare
 *  exactly this version is REJECTED — see loadPolicy. */
export declare const POLICY_SCHEMA_VERSION = "12";
export interface LoopPolicy {
    version: string;
    engine: EnginePolicy;
    prompt: PromptPolicy;
    backend: BackendPolicy;
    evolution: EvolutionPolicy;
    state_file: StateFilePolicy;
    evidence: EvidencePolicy;
    mcp: McpPolicy;
    gate: GatePolicy;
}
export declare const DEFAULT_POLICY: LoopPolicy;
/** Write a full default `loop_policy.json` to the target directory.
 *
 *  The written file contains every configurable key and its default value
 *  so users can discover and tune the system without reading source code.
 *  Skip creation when the file already exists unless `force` is true.
 *
 * @returns The resolved file path and whether it was freshly created.
 */
export declare function writeDefaultPolicy(targetDir: string, force?: boolean): {
    path: string;
    created: boolean;
};
/** v3.8.3: the stable code a broken policy file surfaces as. Every throw
 *  below carries it, so the MCP boundary and the CLI can report a
 *  machine-readable code instead of only prose — the same contract the MCP
 *  tool envelope has had since v3.6. */
export declare const POLICY_INVALID_CODE = "policy_invalid";
/** Load the runtime policy, or fall back to the defaults when no file
 *  declares one.
 *
 *  v3.8.1: the `version` field is load-bearing. Previously it was a
 *  declarative string that NOTHING read, so a policy written for an older
 *  schema was silently merged over the current defaults — options that no
 *  longer exist evaporated and options that changed meaning were applied
 *  under their old name. Now a file either declares the current schema
 *  version or the load fails, and the failure surfaces as `policy_invalid`
 *  rather than the loop running on a configuration nobody chose.
 *
 *  v3.8.3: a MISSING file still falls through to the defaults — running with
 *  no policy file is normal. A file that IS there but cannot be read or
 *  parsed no longer does: it is a defect the operator has to see. The old bare
 *  `catch` could not tell "no file" from "EACCES" from "bad JSON", so a
 *  mistyped or half-written policy ran the loop on defaults while the operator
 *  believed their configuration was in force — the same outcome the version
 *  boundary above exists to prevent. A file that exists is a declaration, so
 *  its defects propagate. */
export declare function loadPolicy(path?: string): LoopPolicy;
export declare function getPolicy(path?: string): LoopPolicy;
export declare function resetPolicy(): void;
/** v3.2: Test-only injection — mirrors resetPolicy so tests can exercise a
 *  specific policy configuration (e.g. state_file.enabled=false). */
export declare function setPolicyForTest(next: LoopPolicy): void;
/** v3.8/v4.1.1: The ONE normalization of a configured command. A policy file
 *  is JSON, so an entry may omit optional keys (or carry a value the type says
 *  cannot occur). Registration, the hashed capability, command lookup and
 *  binding freeze all read this shape, so the hash can never disagree with the
 *  configuration the provider actually runs. Pure — no I/O, no probing. */
export declare function normalizeCommandConfig(config: CommandEvidencePolicy): CommandEvidencePolicy;
/** v3.8: Deterministic hash of a command's verification configuration. Used
 *  to prove that a criterion's bound command did not change under the agent
 *  between loop start and evaluation. The input is normalized first
 *  (`normalizeCommandConfig`), so a policy entry that omits an optional key
 *  hashes exactly like the provider that fills the default in. `args` order is
 *  preserved (semantically meaningful); `success_exit_codes` is sorted (an
 *  equivalent set must hash equal). Pure — no I/O, no probing. */
export declare function commandConfigHash(config: CommandEvidencePolicy): string;
/** v3.8: Static verification capability — a pure function of policy, so it is
 *  byte-identical across retries of the same round and reproducible by
 *  replay/audit from committed facts. It contains NO probing, no filesystem
 *  access, and no provider-registry state; readiness of the runtime
 *  environment is a `doctor` concern, not a hashed fact. */
export declare function deriveConfiguredCapability(policy: LoopPolicy): ConfiguredCapability;
/** The ONE "verification is configured" predicate. A command is usable for
 *  machine verification when it is enabled and after-capable. Capability
 *  derivation, the coordinator's persisted posture fact and the verification
 *  gate all read this, so none can disagree about whether the runtime had a
 *  machine-verifiable path this round. */
export declare function isVerificationConfigured(policy?: LoopPolicy): boolean;
/** v3.3/v3.8/v4.1.1: Whether a command name may back a criterion binding. The
 *  comparison is on the normalized (trimmed) name, so a policy entry with
 *  incidental whitespace is still the same command everywhere. An enabled
 *  after-capable command is what the runtime can actually observe at
 *  evaluation time. */
export declare function isConfiguredCommand(name: string): boolean;
export declare function validateLoopId(loopId: string): void;
export declare function resolveStateDirectory(workspaceRoot: string, configuredDirectory: string): string;
export declare function writeStateFile(loopId: string, content: string | undefined): void;
//# sourceMappingURL=policy.d.ts.map