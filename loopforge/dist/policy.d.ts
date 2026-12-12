import type { ConfiguredCapability } from "./protocol.js";
export interface EnginePolicy {
    /** The Operator's hard round budget. */
    max_rounds: number;
    /** v3.9.6: allow the Agent to submit a top-level recovery request. Default:
     *  true. */
    agent_recovery_enabled: boolean;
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
    /** v3.9.4: initial criteria accepted by `loopforge_start`. Excess distinct entries reject startup. */
    max_start_criteria: number;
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
/** v3.8.1: the policy schema version. A policy file that does not declare
 *  exactly this version is REJECTED — see loadPolicy. v4.1.4 removed the
 *  stall lookback and the enforcement escalation switch. v4.1.5 removed the
 *  opt-in gate layer; operator assistance is an always-available collaboration
 *  action, not a policy switch. */
export declare const POLICY_SCHEMA_VERSION = "15";
export interface LoopPolicy {
    version: string;
    engine: EnginePolicy;
    prompt: PromptPolicy;
    backend: BackendPolicy;
    evolution: EvolutionPolicy;
    state_file: StateFilePolicy;
    evidence: EvidencePolicy;
    mcp: McpPolicy;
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
/** Shared command defaults for capability rendering, configuration hashing and execution. */
export declare function normalizeCommandConfig(config: CommandEvidencePolicy): CommandEvidencePolicy;
/** Observation identity. Preserve argument order and normalize the set of successful exit codes. */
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
export declare function validateLoopId(loopId: string): void;
export declare function resolveStateDirectory(workspaceRoot: string, configuredDirectory: string): string;
/** The vault has a dedicated directory. State files may share a directory
 *  with project files, even the workspace root. Git observations, automatic
 *  and mid-round checkpoints, and restores must agree on this boundary. */
export declare function runtimeWorkspacePaths(workspace: string): {
    workspace: string;
    stateDir: string;
    exclude: (path: string) => boolean;
};
export declare function writeStateFile(loopId: string, content: string | undefined): void;
/** A reference is current only at the path the compiler rendered and with
 *  the exact bytes it produced. The Markdown's own preamble proves neither. */
export declare function stateFileDigest(path: string, content: string | Buffer): string;
export declare function stateFileMatches(loopId: string, digest: string): boolean;
//# sourceMappingURL=policy.d.ts.map