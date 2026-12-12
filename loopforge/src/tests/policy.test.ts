/** Tests for policy loading and singleton. */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadPolicy,
  getPolicy,
  resetPolicy,
  DEFAULT_POLICY,
  POLICY_SCHEMA_VERSION,
  POLICY_INVALID_CODE,
} from "../policy.js";

describe("Policy — Defaults", () => {
  beforeEach(() => resetPolicy());

  it("DEFAULT_POLICY has the retained evolution values", () => {
    assert.equal(DEFAULT_POLICY.version, POLICY_SCHEMA_VERSION);
    assert.equal(DEFAULT_POLICY.evolution.max_start_criteria, 12);
    assert.equal("constraints" in DEFAULT_POLICY, false);
    assert.equal("max_objective_versions" in DEFAULT_POLICY.evolution, false);
  });

  it("v4.1.4: the engine carries no stall window and no escalation switch", () => {
    assert.deepEqual(
      Object.keys(DEFAULT_POLICY.engine).sort(),
      ["agent_recovery_enabled", "max_rounds"],
      "the stall lookback and the escalation switch are removed",
    );
  });

  it("uses the typed LoopStore root", () => {
    assert.equal(DEFAULT_POLICY.backend.root_dir, ".loopforge");
  });

  it("v3.8: evidence policy carries providers, timeout, and commands only", () => {
    assert.deepEqual(Object.keys(DEFAULT_POLICY.evidence).sort(), ["commands", "providers", "timeout_ms"]);
    // Old loop_policy.json files (missing keys) fall back to the defaults via
    // deepMerge — no migration needed (the v3.8 deletions simply inherit).
    resetPolicy();
    const policy = getPolicy("nonexistent_policy.json");
    assert.deepEqual(policy.evidence.commands, []);
  });
});

describe("Policy — Loading", () => {
  beforeEach(() => resetPolicy());

  it("getPolicy returns DEFAULT_POLICY when no file found", () => {
    resetPolicy();
    const policy = getPolicy("nonexistent_policy.json");
    assert.equal(policy.version, POLICY_SCHEMA_VERSION);
    assert.equal("constraints" in policy, false);
  });

  it("getPolicy is a singleton within a session", () => {
    resetPolicy();
    const p1 = getPolicy();
    const p2 = getPolicy();
    assert.strictEqual(p1, p2);
  });

  it("resetPolicy clears the singleton", () => {
    resetPolicy();
    const p1 = getPolicy();
    resetPolicy();
    const p2 = getPolicy();
    assert.notStrictEqual(p1, p2);
  });

  it("loadPolicy returns defaults when no file declares a policy", () => {
    const policy = loadPolicy("/nonexistent/path.json");
    assert.equal("constraints" in policy, false);
    assert.equal(policy.version, POLICY_SCHEMA_VERSION);
  });
});

/** Write a policy file into a throwaway directory and run loadPolicy on it. */
function withPolicyFile(
  body: Record<string, unknown> | string,
  run: (path: string) => void,
): void {
  const dir = mkdtempSync(join(tmpdir(), "lf-policy-"));
  try {
    const path = join(dir, "loop_policy.json");
    // A raw string body is needed for keys an object literal cannot carry
    // ("__proto__" in a literal sets the prototype; JSON.parse makes it an
    // own property — and the file on disk is what the runtime reads).
    writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
    run(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Policy — the schema version is a boundary", () => {
  beforeEach(() => resetPolicy());

  it("loads the shipped loop_policy.json and inherits the keys it omits", () => {
    const policy = loadPolicy("loop_policy.json");
    assert.equal(policy.version, POLICY_SCHEMA_VERSION);
    assert.equal("gate" in policy, false,
      "v4.1.5 removed the opt-in gate layer");
  });

  it("v4.0.9: machine backtrack policy keys are absent and rejected as unknown", () => {
    const policy = loadPolicy("loop_policy.json");
    const engine = policy.engine as unknown as Record<string, unknown>;
    assert.equal("backtrack_enabled" in engine, false);
    assert.equal("backtrack_max_depth" in engine, false);
    assert.equal("backtrack_preserve_discoveries" in engine, false);
    assert.equal("recovery_preserve_discoveries" in engine, false,
      "v4.1.1 deleted automatic preservation of abandoned discoveries");
    withPolicyFile(
      { version: POLICY_SCHEMA_VERSION, engine: { backtrack_enabled: true } },
      (path) => {
        assert.throws(() => loadPolicy(path), /unknown policy key/);
      },
    );
  });

  it("v3.9.5: rejects the removed l2_pointer_enabled key as unknown", () => {
    withPolicyFile(
      { version: POLICY_SCHEMA_VERSION, prompt: { l2_pointer_enabled: true } },
      (path) => {
        assert.throws(() => loadPolicy(path), /unknown policy key/);
      },
    );
  });

  it("REJECTS a file that declares a different schema version", () => {
    // v3.8.1: the version field used to be declarative — NOTHING read it — so
    // a policy written for an older schema was silently merged over the
    // current defaults. Now the file either declares this version or it is a
    // defect, reported instead of half-applied.
    withPolicyFile({ version: "3" }, (path) => {
      assert.throws(
        () => loadPolicy(path),
        /does not match the current schema version/,
      );
    });
  });

  it("REJECTS a file with no schema version at all", () => {
    withPolicyFile({ engine: { max_rounds: 5 } }, (path) => {
      assert.throws(() => loadPolicy(path), /does not match the current schema version/);
    });
  });

  it("v3.9: reports the version, not a stray key, for a pre-5 policy", () => {
    // The evolution surface lost `progress_stall_threshold` when the stall
    // evaluator became machine-only. A v4 file still carrying it must fail as
    // an outdated schema — the honest reason — rather than as an unknown key,
    // which would send the operator looking for a typo.
    withPolicyFile(
      { version: "4", evolution: { progress_stall_threshold: 0.05 } },
      (path) => {
        assert.throws(
          () => loadPolicy(path),
          /does not match the current schema version/,
        );
      },
    );
  });

  it("REJECTS an unknown key instead of ignoring it", () => {
    // A typo used to be announced and then ignored, so the loop ran on a value
    // the operator never set.
    withPolicyFile(
      { version: POLICY_SCHEMA_VERSION, engin: { max_rounds: 5 } },
      (path) => {
        assert.throws(() => loadPolicy(path), /unknown policy key "engin"/);
      },
    );
  });

  it("v3.8.1: REJECTS an unknown key inside a command entry", () => {
    // An array replaces the default wholesale (the default list is empty), so
    // element keys were never checked: `"enable": true` — a typo for
    // `enabled` — was accepted, and the command silently never registered.
    withPolicyFile(
      {
        version: POLICY_SCHEMA_VERSION,
        evidence: {
          commands: [{
            name: "verify",
            enable: true,
            executable: "node",
            args: ["-e", "0"],
            phase: "after",
            required: true,
            timeout_ms: 5000,
            max_output_chars: 2000,
            success_exit_codes: [0],
          }],
        },
      },
      (path) => {
        assert.throws(() => loadPolicy(path), /unknown policy key "commands\[\]\.enable"/);
      },
    );
  });

  it("v3.8.1: REJECTS a key inherited from Object.prototype", () => {
    // `key in result` is true for "constructor" / "__proto__" / "toString",
    // so those were merged as if the schema declared them — and assigning
    // "__proto__" replaced the policy object's own prototype.
    withPolicyFile(
      { version: POLICY_SCHEMA_VERSION, constructor: { x: 1 } },
      (path) => {
        assert.throws(() => loadPolicy(path), /unknown policy key "constructor"/);
      },
    );
    withPolicyFile(
      `{"version":"${POLICY_SCHEMA_VERSION}","__proto__":{"toString":1}}`,
      (path) => {
        assert.throws(() => loadPolicy(path), /unknown policy key "__proto__"/);
      },
    );
  });
});

describe("Policy — a file that exists is a declaration", () => {
  beforeEach(() => resetPolicy());

  /** Run `fn` against a throwaway path whose policy file is a DIRECTORY, so
   *  the read fails with something other than ENOENT — portable enough to
   *  exercise "present but unreadable" on every platform. */
  const withUnreadablePolicy = (fn: (path: string) => void): void => {
    const dir = mkdtempSync(join(tmpdir(), "lf-policy-dir-"));
    try {
      const path = join(dir, "loop_policy.json");
      mkdirSync(path);
      fn(path);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("still falls back to the defaults when there is simply no file", () => {
    // Running with no policy file is normal and must stay silent.
    const policy = loadPolicy(join(tmpdir(), "lf-absent", "loop_policy.json"));
    assert.equal(policy.version, POLICY_SCHEMA_VERSION);
    assert.equal(policy.engine.max_rounds, DEFAULT_POLICY.engine.max_rounds);
  });

  it("REJECTS a file that is present but cannot be read", () => {
    // v3.8.3: the old bare catch could not tell ENOENT from EACCES, so a
    // policy the operator could not read ran the loop on defaults while they
    // believed their configuration was in force.
    withUnreadablePolicy((path) => {
      assert.throws(() => loadPolicy(path), /cannot be read/);
    });
  });

  it("REJECTS a file that is present but not valid JSON", () => {
    withPolicyFile("{ not json", (path) => {
      assert.throws(() => loadPolicy(path), /is not valid JSON/);
    });
  });

  it("REJECTS a file that parses to something other than an object", () => {
    withPolicyFile("[1, 2]", (path) => {
      assert.throws(() => loadPolicy(path), /must contain a JSON object/);
    });
  });

  it("carries the stable policy_invalid code, not just prose", () => {
    withPolicyFile("{ not json", (path) => {
      try {
        loadPolicy(path);
        assert.fail("a malformed policy must not load");
      } catch (error) {
        assert.equal((error as { code?: string }).code, POLICY_INVALID_CODE);
      }
    });
    withPolicyFile({ version: "3" }, (path) => {
      try {
        loadPolicy(path);
        assert.fail("a version mismatch must not load");
      } catch (error) {
        assert.equal((error as { code?: string }).code, POLICY_INVALID_CODE);
      }
    });
  });
});

it("rejects invalid policy values before normalization or command registration", () => {
  const cmd = {name: "verify", executable: "node"};
  for (const override of [
    {evidence: {commands: [{...cmd, required: "true"}]}},
    {evidence: {commands: [{...cmd, enabled: "false"}]}},
    {evidence: {commands: [cmd, {...cmd, name: " verify " }]}},
    {evidence: {commands: [{...cmd, args: [42]}]}},
    {evidence: {providers: ["git", "git"]}},
    {engine: {max_rounds: 0}}, {mcp: {session_lease_ms: 10000}}, {prompt: null},
  ]) withPolicyFile({version: POLICY_SCHEMA_VERSION, ...override}, path =>
    assert.throws(() => loadPolicy(path), {code: POLICY_INVALID_CODE}));
});
