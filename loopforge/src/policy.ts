import { atomicWriteFile } from "./durable-file.js";
/** Externalized LoopForge runtime policy. */

import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, basename, relative, resolve, sep } from "node:path";
import { containInWorkspace } from "./workspace.js";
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
export const POLICY_SCHEMA_VERSION = "15";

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

export const DEFAULT_POLICY: LoopPolicy = {
  version: POLICY_SCHEMA_VERSION,
  engine: { max_rounds: 200, agent_recovery_enabled: true },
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

function parsePolicy(raw: Record<string, unknown>): LoopPolicy {
  const result = structuredClone(DEFAULT_POLICY);
  const fail = (key: string, reason: string): never => {
    throw new Error(key + ": expected " + reason);
  };
  function validate(key: string, value: unknown, sample: unknown): void {
    if (typeof sample === "boolean" && typeof value !== "boolean") fail(key, "boolean");
    if (typeof sample === "string" && (typeof value !== "string" || !value.trim() || value.includes("\0"))) fail(key, "nonempty string");
    if (typeof sample === "number") {
      const min = /max_output_chars|max_discovered_constraints_per_round/.test(key) ? 0 : 1;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min ||
          (key.endsWith("_ms") && value > 2147483647)) fail(key, "integer in range");
    }
  }
  const names = new Set<string>();
  function command(item: unknown, index: number): CommandEvidencePolicy {
    const at = "evidence.commands[" + index + "]";
    if (!item || typeof item !== "object" || Array.isArray(item)) return fail(at, "object");
    const row = item as Record<string, unknown>;
    const shape = { ...normalizeCommandConfig({} as CommandEvidencePolicy), cwd: "." };
    for (const key of Object.keys(row)) {
      if (!ARRAY_ELEMENT_KEYS.commands!.has(key)) throw new Error('unknown policy key "commands[].' + key + '" at ' + at);
      validate(at + "." + key, row[key], shape[key as keyof typeof shape]);
    }
    validate(at + ".name", row.name, "");
    validate(at + ".executable", row.executable, "");
    if (row.phase !== undefined && row.phase !== "after" && row.phase !== "both") fail(at + ".phase", "after or both");
    if (row.args !== undefined && (!Array.isArray(row.args) || row.args.some(v => typeof v !== "string" || v.includes("\0")))) fail(at + ".args", "string array");
    const codes = row.success_exit_codes;
    if (codes !== undefined && (!Array.isArray(codes) || !codes.length ||
        !codes.every(Number.isSafeInteger) || new Set(codes).size !== codes.length)) fail(at + ".success_exit_codes", "distinct integers");
    const cmd = normalizeCommandConfig(row as unknown as CommandEvidencePolicy);
    if (names.has(cmd.name)) fail(at + ".name", "unique command id");
    names.add(cmd.name);
    return cmd;
  }
  function apply(target: Record<string, unknown>, input: Record<string, unknown>, prefix = ""): void {
    for (const [key, value] of Object.entries(input)) {
      const path = prefix + key;
      if (!Object.hasOwn(target, key)) throw new Error('unknown policy key "' + key + '" at ' + path);
      const sample = target[key];
      if (Array.isArray(sample)) {
        if (!Array.isArray(value)) return fail(path, "array");
        if (key === "commands") target[key] = value.map(command);
        else {
          const ids = value.map((v, i) => {
            validate(path + "[" + i + "]", v, "");
            return (v as string).trim();
          });
          if (new Set(ids).size !== ids.length) fail(path, "distinct provider names");
          target[key] = ids;
        }
      } else if (sample && typeof sample === "object") {
        if (!value || typeof value !== "object" || Array.isArray(value)) return fail(path, "object");
        apply(sample as Record<string, unknown>, value as Record<string, unknown>, path + ".");
      } else {
        validate(path, value, sample);
        target[key] = value;
      }
    }
  }
  apply(result as unknown as Record<string, unknown>, raw);
  for (const [field, path] of [
    ["backend.root_dir", result.backend.root_dir],
    ["state_file.directory", result.state_file.directory],
    ...result.evidence.commands.map((cmd, i) => ["evidence.commands[" + i + "].cwd", cmd.cwd ?? "."]),
  ]) {
    try { containInWorkspace(process.cwd(), path!); }
    catch { fail(field!, "a path inside the workspace"); }
  }
  if (result.mcp.session_lease_renew_interval_ms >= result.mcp.session_lease_ms)
    fail("mcp.session_lease_renew_interval_ms", "interval below lease duration");
  return result;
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
      return parsePolicy(raw as Record<string, unknown>);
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

/** Shared command defaults for capability rendering, configuration hashing and execution. */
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

/** Observation identity. Preserve argument order and normalize the set of successful exit codes. */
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

/** The vault has a dedicated directory. State files may share a directory
 *  with project files, even the workspace root. Git observations, automatic
 *  and mid-round checkpoints, and restores must agree on this boundary. */
export function runtimeWorkspacePaths(workspace: string): {
  workspace: string;
  stateDir: string;
  exclude: (path: string) => boolean;
} {
  const policy = getPolicy();
  const stateDir = resolveStateDirectory(workspace, policy.backend.root_dir);
  const referenceDir = policy.state_file.enabled
    ? resolveStateDirectory(workspace, policy.state_file.directory)
    : null;
  const exclude = (path: string): boolean => {
    const absolute = resolve(workspace, path);
    const rel = relative(stateDir, absolute);
    if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`))) return true;
    if (!referenceDir || relative(referenceDir, dirname(absolute)) !== "") return false;
    const name = basename(absolute).replace(/\.tmp\.[a-f0-9]{8}$/, "");
    if (!name.endsWith("-state.md")) return false;
    const id = name.slice(0, -"-state.md".length);
    return !id.includes("..") && LOOP_ID_RE.test(id);
  };
  return { workspace, stateDir, exclude };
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
  atomicWriteFile(target, content);
}

/** A reference is current only at the path the compiler rendered and with
 *  the exact bytes it produced. The Markdown's own preamble proves neither. */
export function stateFileDigest(path: string, content: string | Buffer): string {
  return createHash("sha256").update(path).update("\0").update(content).digest("hex");
}

export function stateFileMatches(loopId: string, digest: string): boolean {
  validateLoopId(loopId);
  const config = getPolicy().state_file;
  if (!config.enabled) return false;
  try {
    const directory = resolveStateDirectory(process.cwd(), config.directory);
    const name = loopId + "-state.md";
    const target = resolve(directory, name);
    if (!lstatSync(target).isFile()) return false;
    return stateFileDigest(config.directory + "/" + name, readFileSync(target)) === digest;
  } catch {
    return false;
  }
}
