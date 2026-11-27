/** Externalized LoopForge runtime policy. */

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { containInWorkspace } from "./workspace.js";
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
export const POLICY_SCHEMA_VERSION = "12";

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

export const DEFAULT_POLICY: LoopPolicy = {
  version: POLICY_SCHEMA_VERSION,
  engine: { stall_lookback_rounds: 3, max_rounds: 200, enforcement_escalation_enabled: true, agent_recovery_enabled: true, recovery_preserve_discoveries: true, unverified_claim_streak_limit: 3 },
  prompt: {
    l0_max_chars: 20000,
    // Fresh L1/L2 contexts receive the complete bounded projection. These
    // remain safety ceilings for the host, not routine memory budgets.
    l1_max_chars: 50000,
    l2_max_chars: 100000,
  },
  backend: { root_dir: ".loopforge" },
  evolution: {
    max_discovered_constraints_per_round: 5,
    max_start_criteria: 12,
    max_active_subgoals: 12,
  },
  state_file: {
    enabled: true,
    directory: ".loopforge/state",
  },
  evidence: { providers: ["git"], timeout_ms: 120_000, commands: [] },
  mcp: {
    session_lease_ms: 30_000,
    session_lease_renew_interval_ms: 10_000,
  },
  gate: {
    enabled: false,
  },
};

/** Write a full default `loop_policy.json` to the target directory.
 *
 *  The written file contains every configurable key and its default value
 *  so users can discover and tune the system without reading source code.
 *  Skip creation when the file already exists unless `force` is true.
 *
 * @returns The resolved file path and whether it was freshly created.
 */
export function writeDefaultPolicy(
  targetDir: string,
  force = false,
): { path: string; created: boolean } {
  const target = resolve(targetDir, "loop_policy.json");
  if (existsSync(target) && !force) {
    return { path: target, created: false };
  }
  writeFileSync(target, JSON.stringify(DEFAULT_POLICY, null, 2) + "\n", "utf8");
  return { path: target, created: true };
}

/** Element keys of the policy's array-of-object fields. An incoming array
 *  REPLACES the default wholesale (the default list is empty), so element keys
 *  are not otherwise checked: a typo inside a command ("enable" for "enabled")
 *  was accepted, and the command then never registered — the loop ran on a
 *  configuration the operator never chose, which is exactly the outcome the
 *  version boundary of v3.8.1 exists to prevent. */
const ARRAY_ELEMENT_KEYS: Record<string, ReadonlySet<string>> = {
  commands: new Set([
    "name", "enabled", "executable", "args", "cwd", "phase", "required",
    "timeout_ms", "max_output_chars", "success_exit_codes",
  ]),
};

/** Merge a declared policy file over the defaults.
 *
 *  v3.8.1: an unknown key is an ERROR, not a warning. A typo used to be
 *  announced and then ignored, so the loop ran on a value the operator never
 *  set — the one outcome a configuration defect must never produce. */
function deepMerge<T>(defaults: T, overrides: Record<string, unknown>): T {
  const result = { ...defaults } as Record<string, unknown>;
  for (const key of Object.keys(overrides)) {
    const current = result[key];
    const incoming = overrides[key];
    // `Object.hasOwn`, not `in`: the `in` operator also reports keys inherited
    // from Object.prototype, so "constructor" / "__proto__" / "toString" were
    // treated as known keys and merged (or, for "__proto__", replaced this
    // object's prototype) instead of being rejected.
    const known = Object.hasOwn(result, key);
    if (
      known && current !== null && incoming !== null &&
      typeof current === "object" && !Array.isArray(current) &&
      typeof incoming === "object" && !Array.isArray(incoming)
    ) {
      result[key] = deepMerge(
        current as Record<string, unknown>,
        incoming as Record<string, unknown>,
      );
    } else if (known) {
      const elementKeys = Array.isArray(incoming) ? ARRAY_ELEMENT_KEYS[key] : undefined;
      if (elementKeys) {
        for (const item of incoming as unknown[]) {
          if (typeof item !== "object" || item === null || Array.isArray(item)) {
            throw new Error(
              `policy "${key}" entries must be objects — one entry is ` +
              `${Array.isArray(item) ? "an array" : typeof item}.`,
            );
          }
          for (const itemKey of Object.keys(item)) {
            if (!elementKeys.has(itemKey)) {
              throw new Error(
                `unknown policy key "${key}[].${itemKey}" — remove it, or fix ` +
                "the typo. This release carries no compatibility layer: a " +
                "config written for an older schema is not a valid config for " +
                "this one.",
              );
            }
          }
        }
      }
      result[key] = incoming;
    } else {
      throw new Error(
        `unknown policy key "${key}" — remove it, or fix the typo. ` +
        "This release carries no compatibility layer: a config written for an " +
        "older schema is not a valid config for this one.",
      );
    }
  }
  return result as T;
}

/** v3.8.3: the stable code a broken policy file surfaces as. Every throw
 *  below carries it, so the MCP boundary and the CLI can report a
 *  machine-readable code instead of only prose — the same contract the MCP
 *  tool envelope has had since v3.6. */
export const POLICY_INVALID_CODE = "policy_invalid";

/** Tag a defect as a policy defect. Message text is for humans; the code is
 *  what callers branch on. */
function policyInvalid(message: string): Error {
  const error = new Error(message);
  (error as { code?: string }).code = POLICY_INVALID_CODE;
  return error;
}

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
export function loadPolicy(path?: string): LoopPolicy {
  const candidates = [path, "loop_policy.json"].filter(Boolean) as string[];
  for (const candidate of candidates) {
    const file = resolve(candidate);
    let source: string;
    try {
      source = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        continue; // no file here — try the next candidate
      }
      throw policyInvalid(
        `policy file ${file} cannot be read (${(error as Error).message}). ` +
        "Fix it or delete it; `loopforge doctor` reports the current state.",
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(source);
    } catch (error) {
      throw policyInvalid(
        `policy file ${file} is not valid JSON (${(error as Error).message}). ` +
        "Fix it or delete it; `loopforge doctor` reports the current state.",
      );
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw policyInvalid(
        `policy file ${file} must contain a JSON object. ` +
        "Fix it or delete it; `loopforge doctor` reports the current state.",
      );
    }
    const version = (raw as Record<string, unknown>).version;
    if (version !== POLICY_SCHEMA_VERSION) {
      throw policyInvalid(
        `policy version ${JSON.stringify(version)} does not match the current ` +
        `schema version "${POLICY_SCHEMA_VERSION}". Update the file; there is ` +
        "no migration path.",
      );
    }
    try {
      return deepMerge(DEFAULT_POLICY, raw as Record<string, unknown>);
    } catch (error) {
      // An unknown key is the same class of defect as a bad version: the file
      // declares a configuration the runtime cannot honour.
      throw policyInvalid((error as Error).message);
    }
  }
  return structuredClone(DEFAULT_POLICY);
}

let policy: LoopPolicy | null = null;

export function getPolicy(path?: string): LoopPolicy {
  // Explicit path: always (re)load from that file.
  // No path: cache the default lookup so loadPolicy only runs once.
  if (path) return loadPolicy(path);
  policy ??= loadPolicy();
  return policy;
}

export function resetPolicy(): void {
  policy = null;
}

/** v3.2: Test-only injection — mirrors resetPolicy so tests can exercise a
 *  specific policy configuration (e.g. state_file.enabled=false). */
export function setPolicyForTest(next: LoopPolicy): void {
  policy = next;
}

/** v3.8/v4.1.1: The ONE normalization of a configured command. A policy file
 *  is JSON, so an entry may omit optional keys (or carry a value the type says
 *  cannot occur). Registration, the hashed capability, command lookup and
 *  binding freeze all read this shape, so the hash can never disagree with the
 *  configuration the provider actually runs. Pure — no I/O, no probing. */
export function normalizeCommandConfig(
  config: CommandEvidencePolicy,
): CommandEvidencePolicy {
  const name = typeof config.name === "string" && config.name.trim()
    ? config.name.trim()
    : "invalid-config";
  const executable = typeof config.executable === "string"
    ? config.executable.trim()
    : "";
  const args = Array.isArray(config.args)
    ? config.args.filter((arg): arg is string => typeof arg === "string")
    : [];
  const successExitCodes = Array.isArray(config.success_exit_codes)
    ? config.success_exit_codes.filter((code) => Number.isInteger(code))
    : [0];
  return {
    name,
    enabled: config.enabled === true,
    executable,
    args,
    ...(typeof config.cwd === "string" ? { cwd: config.cwd } : {}),
    phase: config.phase === "both" ? "both" : "after",
    required: config.required === true,
    timeout_ms: Number.isFinite(config.timeout_ms) ? config.timeout_ms : 120_000,
    max_output_chars: Number.isFinite(config.max_output_chars)
      ? config.max_output_chars
      : 20_000,
    success_exit_codes: successExitCodes,
  };
}

/** v3.8: Deterministic hash of a command's verification configuration. Used
 *  to prove that a criterion's bound command did not change under the agent
 *  between loop start and evaluation. The input is normalized first
 *  (`normalizeCommandConfig`), so a policy entry that omits an optional key
 *  hashes exactly like the provider that fills the default in. `args` order is
 *  preserved (semantically meaningful); `success_exit_codes` is sorted (an
 *  equivalent set must hash equal). Pure — no I/O, no probing. */
export function commandConfigHash(config: CommandEvidencePolicy): string {
  const normalized = normalizeCommandConfig(config);
  return createHash("sha256").update(stableStringifyPolicy({
    name: normalized.name,
    executable: normalized.executable,
    args: [...normalized.args],
    cwd: normalized.cwd ?? ".",
    phase: normalized.phase,
    required: normalized.required === true,
    timeout_ms: normalized.timeout_ms,
    max_output_chars: normalized.max_output_chars,
    success_exit_codes: [...normalized.success_exit_codes].sort((a, b) => a - b),
  })).digest("hex");
}

/** Stable JSON: object keys sorted recursively, so a key-order change never
 *  changes the hash. Arrays keep their order. */
function stableStringifyPolicy(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringifyPolicy(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringifyPolicy(item)}`).join(",")}}`;
}

/** v3.8: Static verification capability — a pure function of policy, so it is
 *  byte-identical across retries of the same round and reproducible by
 *  replay/audit from committed facts. It contains NO probing, no filesystem
 *  access, and no provider-registry state; readiness of the runtime
 *  environment is a `doctor` concern, not a hashed fact. */
export function deriveConfiguredCapability(policy: LoopPolicy): ConfiguredCapability {
  const providers = (Array.isArray(policy.evidence?.providers) ? policy.evidence.providers : [])
    .filter((name): name is string => typeof name === "string" && name.trim().length > 0)
    .map((providerId) => ({ providerId }));
  const commands = (Array.isArray(policy.evidence?.commands) ? policy.evidence.commands : [])
    .map((command) => normalizeCommandConfig(command))
    .map((command) => ({
      commandId: command.name,
      enabled: command.enabled === true,
      phase: command.phase,
      required: command.required === true,
      configHash: commandConfigHash(command),
    }));
  return {
    schemaVersion: 1,
    providers,
    commands,
    observationConfigured: providers.length > 0,
    // Every configured command runs in the after phase ("after" or "both"),
    // so an enabled command is exactly what makes machine verification
    // possible.
    verificationConfigured: isVerificationConfigured(policy),
  };
}

/** The ONE "verification is configured" predicate. A command is usable for
 *  machine verification when it is enabled and after-capable. Capability
 *  derivation, the coordinator's persisted posture fact and the verification
 *  gate all read this, so none can disagree about whether the runtime had a
 *  machine-verifiable path this round. */
export function isVerificationConfigured(policy: LoopPolicy = getPolicy()): boolean {
  const commands = Array.isArray(policy.evidence?.commands) ? policy.evidence.commands : [];
  return commands.some((command) => {
    const normalized = normalizeCommandConfig(command);
    return normalized.enabled &&
      (normalized.phase === "after" || normalized.phase === "both");
  });
}

/** v3.3/v3.8/v4.1.1: Whether a command name may back a criterion binding. The
 *  comparison is on the normalized (trimmed) name, so a policy entry with
 *  incidental whitespace is still the same command everywhere. An enabled
 *  after-capable command is what the runtime can actually observe at
 *  evaluation time. */
export function isConfiguredCommand(name: string): boolean {
  const wanted = typeof name === "string" ? name.trim() : "";
  if (!wanted) return false;
  const commands = getPolicy().evidence?.commands ?? [];
  return commands.some((command) => {
    const normalized = normalizeCommandConfig(command);
    return normalized.enabled && normalized.name === wanted &&
      (normalized.phase === "after" || normalized.phase === "both");
  });
}

const LOOP_ID_RE = /^[a-zA-Z0-9][-a-zA-Z0-9_:.]{0,127}$/;

export function validateLoopId(loopId: string): void {
  if (typeof loopId !== "string" || !loopId) {
    throw new Error("Invalid loopId: must be a non-empty string");
  }
  if (loopId.includes("..")) throw new Error('Invalid loopId: ".." is not allowed');
  if (loopId.includes("/") || loopId.includes("\\")) {
    throw new Error("Invalid loopId: path separators are not allowed");
  }
  if (!LOOP_ID_RE.test(loopId)) {
    throw new Error(
      "Invalid loopId: use at most 128 alphanumeric, hyphen, underscore, colon, or dot characters",
    );
  }
}

export function resolveStateDirectory(
  workspaceRoot: string,
  configuredDirectory: string,
): string {
  // v3.3.1: delegated to the single shared containment check (workspace.ts).
  // Behavior note: an EXISTING configured directory now resolves through
  // symlinks to its real location (the old implementation returned the
  // lexical path) — writes can never land behind the workspace's back via a
  // symlinked alias. Absent first-run directories keep the lexical path.
  return containInWorkspace(workspaceRoot, configuredDirectory);
}

export function writeStateFile(loopId: string, content: string | undefined): void {
  if (!content) return;
  validateLoopId(loopId);
  const config = getPolicy().state_file;
  if (!config.enabled) return;
  const directory = resolveStateDirectory(process.cwd(), config.directory);
  mkdirSync(directory, { recursive: true });
  // v3.3.1: the double resolveStateDirectory call was redundant — the
  // containment check is pure; one resolution serves mkdir, target, tmp.
  const target = resolve(directory, `${loopId}-state.md`);
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
    throw new Error("State file target must not be a symbolic link");
  }
  // Derived views are rewritten only when the rendered content actually
  // changed. A long loop re-prepares the same state many times; rewriting an
  // identical file is pure I/O and churns the workspace.
  if (existsSync(target) && readFileSync(target, "utf8") === content) {
    return;
  }
  const temporary = resolve(
    directory,
    `.${loopId}-state.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    writeFileSync(temporary, content, "utf8");
    renameSync(temporary, target);
  } finally {
    try { rmSync(temporary, { force: true }); } catch { /* best effort */ }
  }
}
