#!/usr/bin/env node
/** Unified LoopForge command line. */
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { containInWorkspace } from "./workspace.js";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { initializeClient, inspectInstalledSkill, } from "./init.js";
import { exportRecovery } from "./recovery-export.js";
import { FileLoopStore } from "./loop-store.js";
import { getPolicy, validateLoopId, writeDefaultPolicy, DEFAULT_POLICY, POLICY_INVALID_CODE, } from "./policy.js";
import { deriveEvidenceCapability, isProviderRegistered } from "./evidence-provider.js";
import { buildExplain, renderExplain } from "./explain.js";
import { HISTORY_FIELDS, parseHistoryFilter } from "./history-query.js";
import { loadCommittedHistory } from "./history.js";
import { resolveCommandLaunch } from "./command-launch.js";
import { probeRepeatability } from "./command-repeatability.js";
import { McpServer } from "./mcp/server.js";
import { VERSION } from "./version.js";
const explainFlags = new Map(Object.keys(HISTORY_FIELDS).map(key => ["--" + key.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase()), key]));
const explainOptions = [...explainFlags.keys()].map(flag => `[${flag} ${flag === "--file-path" ? "PATH" : "ID"}]`).join(" ");
const HELP = `LoopForge ${VERSION}

Usage:
  loopforge mcp [--workspace DIR]
  loopforge init --client claude|codex|generic [--target DIR] [--workspace DIR] [--force]
  loopforge doctor [--json] [--repeat-command NAME]
      --repeat-command executes one enabled verification command twice in this workspace
  loopforge recovery export --loop ID --transaction ID --output DIR [--json]
  loopforge inspect LOOP_ID [--round N] [--prompt] [--json]
  loopforge explain LOOP_ID [--round N] [--json]
      ${explainOptions}

  --target    where the Forge skill directory is installed
  --force     refresh the skill tree only, preserving any existing loop_policy.json
  --workspace the runtime workspace: loop_policy.json, .loopforge/, and every
              evidence command resolve against it (default: the current directory)
`;
function option(args, name) {
    const index = args.indexOf(name);
    if (index < 0)
        return undefined;
    const value = args[index + 1];
    // v3.8.3: a flag with no value used to be indistinguishable from an absent
    // flag, so `init --client generic --target` silently wrote the policy to the
    // current directory instead of the one the user named.
    if (value === undefined || value.startsWith("-")) {
        throw new Error(`${name} requires a value`);
    }
    return value;
}
function has(args, name) {
    return args.includes(name);
}
/** Reject options a subcommand does not accept. Silently ignoring them made a
 *  typo behave exactly like the flag was never passed. */
function rejectUnknownFlags(args, allowed) {
    for (const arg of args) {
        if (!arg.startsWith("-"))
            continue;
        if (!allowed.includes(arg)) {
            throw new Error(`unknown option: ${arg}`);
        }
    }
}
/** v3.8.3: set the runtime workspace boundary before anything captures it.
 *
 *  `process.cwd()` remains the single workspace boundary — this only chooses
 *  it, and it has to run before the first `getPolicy()`, which caches the
 *  policy for the process lifetime, and before the store root is resolved.
 *  Callers therefore invoke it before constructing any runtime object. */
function enterWorkspace(dir) {
    const target = resolve(dir);
    if (!existsSync(target)) {
        throw new Error(`--workspace ${dir} does not exist (resolved to ${target})`);
    }
    if (!statSync(target).isDirectory()) {
        throw new Error(`--workspace ${dir} is not a directory (resolved to ${target})`);
    }
    process.chdir(target);
}
function print(value, json) {
    if (json)
        process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    else if (typeof value === "string")
        process.stdout.write(`${value}\n`);
    else
        process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
function withoutPrompts(value) {
    if (Array.isArray(value))
        return value.map(withoutPrompts);
    if (!value || typeof value !== "object")
        return value;
    const result = {};
    for (const [key, child] of Object.entries(value)) {
        // v2.14: filter every key CONTAINING "prompt" (case-insensitive
        // substring). The old \bprompt\b word-boundary regex never matched
        // underscore or camelCase keys (full_prompt, current_prompt,
        // renderedPrompt, currentPrompt), so the filter was a silent no-op and
        // `inspect --round N` leaked full prompt text. Prompt artifacts are
        // kept as metadata only — renderedPrompt IS the prompt text itself.
        if (/prompt/i.test(key)) {
            // Prompt artifacts are kept as metadata only (level, hashes) — the
            // rendered text is the prompt itself.
            if ((key === "promptArtifact" || key === "prompt_artifact") &&
                child !== null && typeof child === "object" && !Array.isArray(child)) {
                const { renderedPrompt: _text, ...metadata } = child;
                if (Object.keys(metadata).length > 0)
                    result[key] = metadata;
            }
            continue;
        }
        result[key] = withoutPrompts(child);
    }
    return result;
}
function ensureInsideWorkspace(configured) {
    // v3.3.1: delegated to the single shared containment check (workspace.ts).
    return containInWorkspace(process.cwd(), configured);
}
async function repeatCommandCheck(id, policy) {
    const check = { name: `repeat-command:${id}`, required: true };
    const matches = policy?.evidence.commands.filter(command => command.name === id);
    if (!policy || matches?.length !== 1 || !matches[0]?.enabled) {
        return { ...check, ok: false, detail: "Select one enabled command by its exact name in a valid policy." };
    }
    try {
        const observations = await probeRepeatability(matches[0], policy.evidence.timeout_ms);
        const { runs, sameExit, sameOutput, workspaceChanged } = observations;
        const detail = `exits=${runs.map(run => run.exitCode ?? run.status).join(",")} ` +
            `sameExit=${sameExit ?? "unknown"} sameOutput=${sameOutput ?? "unknown"} ` +
            `workspaceChanged=${workspaceChanged.map(value => value ?? "unknown").join(",")}`;
        // Two identical failures still fail this local diagnostic.
        const ok = runs.every(run => run.status === "passed") && sameExit === true &&
            sameOutput === true && workspaceChanged.every(value => value === false);
        return { ...check, ok, detail, observations };
    }
    catch (error) {
        return { ...check, ok: false, detail: String(error) };
    }
}
async function doctor(json, repeat) {
    const checks = [];
    // v3.8.1: loading the policy is itself a CHECK. It used to run first and
    // throw, so `doctor --json` died on exactly the defect it exists to
    // diagnose (a file that does not declare this schema version, or carries an
    // unknown key) — README promised a policy-structure check and the one
    // situation that needs it produced no report at all. The remaining checks
    // run against the defaults so a broken policy file still yields a report.
    let policy;
    let policyLoaded = false;
    try {
        policy = getPolicy();
        policyLoaded = true;
        checks.push({
            name: "policy",
            ok: true,
            required: true,
            detail: `schema version ${policy.version}, ${policy.evidence.commands.length} command(s)`,
        });
    }
    catch (error) {
        checks.push({
            name: "policy",
            ok: false,
            required: true,
            // An actionable next step, not just the defect: the runtime only falls
            // back to defaults when no file exists at all, so a broken file has to
            // be fixed or removed before anything runs.
            detail: `${String(error)} — fix it or delete it, then run doctor again.`,
        });
        policy = structuredClone(DEFAULT_POLICY);
    }
    const nodeMajor = Number(process.versions.node.split(".")[0]);
    checks.push({
        name: "node",
        ok: nodeMajor >= 18,
        required: true,
        detail: `Node ${process.versions.node} (requires >=18)`,
    });
    try {
        const root = resolve(policy.backend.root_dir);
        let writable = root;
        while (!existsSync(writable))
            writable = dirname(writable);
        accessSync(writable, constants.W_OK);
        checks.push({ name: "store", ok: true, required: true, detail: root });
    }
    catch (error) {
        checks.push({
            name: "store",
            ok: false,
            required: true,
            detail: `${String(error)} — create the directory, or point backend.root_dir at one that is writable.`,
        });
    }
    // v3.8.3: state the evidence posture in the same words the round prompts and
    // the MCP responses use — one derivation (`deriveEvidenceCapability`), so
    // doctor cannot describe a capability the runtime does not have. With no
    // command configured this is the row that says what is still possible.
    const capability = deriveEvidenceCapability(policy);
    checks.push({
        name: "evidence",
        ok: capability.verificationConfigured,
        required: false,
        detail: capability.verificationConfigured
            ? `${capability.commands.filter((command) => command.ready).length} enabled after-capable command(s) can provide machine evidence`
            : capability.warnings[0] ??
                "no enabled verification command is configured — add one to evidence.commands",
    });
    const git = spawnSync("git", ["--version"], {
        encoding: "utf8",
        shell: false,
        windowsHide: true,
    });
    checks.push({
        name: "git",
        ok: git.status === 0,
        required: false,
        detail: git.status === 0 ? git.stdout.trim() : "unavailable (git evidence will be skipped)",
    });
    // v3.8: provider names must be registered (registration is code state, so
    // it is a doctor concern, never a hashed capability fact).
    for (const provider of policy.evidence.providers ?? []) {
        checks.push({
            name: `provider:${provider}`,
            ok: isProviderRegistered(provider),
            required: true,
            detail: isProviderRegistered(provider)
                ? "registered"
                : "no provider factory is registered for this name — remove it from evidence.providers",
        });
    }
    // v3.8: command ids must be unique — a duplicate name makes item
    // verification ambiguous.
    const seenCommandIds = new Map();
    for (const command of policy.evidence.commands) {
        seenCommandIds.set(command.name, (seenCommandIds.get(command.name) ?? 0) + 1);
    }
    for (const [name, count] of seenCommandIds) {
        if (count > 1) {
            checks.push({
                name: `command-id:${name}`,
                ok: false,
                required: true,
                detail: `duplicate command id declared ${count} times — item verification would be ambiguous; give each command a unique name`,
            });
        }
    }
    for (const command of policy.evidence.commands) {
        if (!command.enabled)
            continue;
        let ok = true;
        let detail = `${command.executable} ${command.args.join(" ")}`.trim();
        try {
            if (!command.name || !command.executable)
                throw new Error("name and executable are required");
            if (!Array.isArray(command.args))
                throw new Error("args must be an array");
            if (!(Number.isFinite(command.timeout_ms) && command.timeout_ms > 0)) {
                throw new Error("timeout_ms must be a positive number");
            }
            if (!(Number.isFinite(command.max_output_chars) && command.max_output_chars > 0)) {
                throw new Error("max_output_chars must be a positive number");
            }
            // Static launch resolution, never execution. On Windows an UNKNOWN batch
            // shim needs a directly executable file; npm/npx already resolve to
            // their Node CLI. Report an unresolvable shim here instead of letting
            // the round discover an error observation.
            const launch = resolveCommandLaunch(command.executable, {
                cwd: process.cwd(),
                env: process.env,
                platform: process.platform,
            });
            if (!launch.launchable) {
                if (launch.reason === "not_found") {
                    throw new Error(`executable "${command.executable}" is not on PATH`);
                }
                if (launch.reason === "windows_batch_requires_shell") {
                    throw new Error(`executable "${command.executable}" resolves to ${launch.resolvedPath}, ` +
                        "a Windows batch shim that shell:false cannot launch; configure a " +
                        "directly spawnable executable (for example node plus a script)");
                }
                throw new Error(`executable "${command.executable}" resolves to ${launch.resolvedPath} but is not executable`);
            }
            if (command.cwd) {
                const cwd = ensureInsideWorkspace(command.cwd);
                if (existsSync(cwd) && !statSync(cwd).isDirectory())
                    throw new Error("cwd is not a directory");
            }
        }
        catch (error) {
            ok = false;
            // Every failure here is a policy defect the operator can fix in place.
            detail = `${String(error)} — fix this entry in evidence.commands.`;
        }
        checks.push({
            name: `command:${command.name || "unnamed"}`,
            ok,
            required: command.required,
            detail: `phase=${command.phase} required=${command.required} ${detail}`,
        });
    }
    // The defaults would report every binding as removed, so drift is only
    // judged against a policy that actually loaded.
    // v4.0.4: the workspace-scoped generic skill is a real runtime input (an
    // Agent reads these rules). An upgrade can leave an older copy behind; warn
    // without failing the workspace, and never touch it from doctor.
    const genericSkillDir = resolve(".loopforge", "skills", "forge");
    const skillStatus = inspectInstalledSkill(genericSkillDir);
    if (skillStatus === "stale") {
        checks.push({
            name: "skill",
            ok: false,
            required: false,
            detail: `${genericSkillDir} differs from this package — run ` +
                "`loopforge init --client generic --force` in this workspace to refresh it",
        });
    }
    // v4.1.7: unreadable loop directories are REPORTED per loop. A legacy or
    // corrupt directory is a warning, never a workspace failure: it cannot hide
    // the readable loops and it is never migrated or repaired automatically.
    try {
        const unreadable = new FileLoopStore(policy.backend.root_dir).listLoops().unreadable;
        for (const loop of unreadable) {
            checks.push({
                name: `loop:${loop.loopId ?? loop.directory}`,
                ok: false,
                required: false,
                detail: `${loop.reason} (store schema ${loop.storeVersion ?? "unknown"}) — ` +
                    `${loop.detail}; it is reported, never migrated.`,
            });
        }
    }
    catch (error) {
        checks.push({
            name: "loops",
            ok: false,
            required: false,
            detail: `the loop store could not be scanned: ${String(error)}`,
        });
    }
    if (repeat !== undefined) {
        checks.push(await repeatCommandCheck(repeat, policyLoaded ? policy : undefined));
    }
    const report = {
        version: VERSION,
        ok: checks.every((check) => check.ok || !check.required),
        checks,
    };
    if (json)
        print(report, true);
    else {
        process.stdout.write(`LoopForge doctor ${VERSION}\n`);
        for (const check of checks) {
            const status = check.ok ? "OK" : check.required ? "FAIL" : "WARN";
            process.stdout.write(`${status}  ${check.name}: ${check.detail}\n`);
        }
    }
    return report.ok ? 0 : 1;
}
/** v3.8: `loopforge explain` — the read-only "why" view over committed rounds. */
function explain(args) {
    const fields = {};
    let loopId;
    let round;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === "--json")
            continue;
        if (arg === "--round") {
            if (round !== undefined)
                throw new Error("duplicate --round");
            round = Number(option(args, arg));
            i++;
        }
        else if (explainFlags.has(arg)) {
            const key = explainFlags.get(arg);
            if (key in fields)
                throw new Error(`duplicate ${arg}`);
            fields[key] = option(args, arg);
            i++;
        }
        else if (arg.startsWith("-") || loopId !== undefined) {
            throw new Error(`unexpected explain argument ${arg}`);
        }
        else
            loopId = arg;
    }
    const filter = Object.keys(fields).length ? parseHistoryFilter(fields) : undefined;
    if (!loopId) {
        process.stderr.write("loopforge explain: LOOP_ID is required\n");
        return 1;
    }
    try {
        validateLoopId(loopId);
    }
    catch (error) {
        process.stderr.write(`loopforge explain: ${String(error)}\n`);
        return 1;
    }
    if (round !== undefined && (!Number.isSafeInteger(round) || round < 1)) {
        process.stderr.write("loopforge explain: --round must be a positive integer\n");
        return 1;
    }
    const store = new FileLoopStore(getPolicy().backend.root_dir);
    // v4.0.9: the CLI reads the SAME committed-history window as every other
    // surface; legacy rounds and governance facts arrive with it.
    const history = loadCommittedHistory(store, loopId);
    const result = buildExplain(loopId, history, round, filter);
    print(has(args, "--json") ? result : renderExplain(result), has(args, "--json"));
    return 0;
}
function inspect(args) {
    let loopId;
    let roundText;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === "--json" || arg === "--prompt")
            continue;
        if (arg === "--round") {
            if (roundText !== undefined)
                throw new Error("duplicate --round");
            roundText = option(args, arg);
            i++;
        }
        else if (arg.startsWith("-") || loopId !== undefined) {
            throw new Error(`unexpected inspect argument ${arg}`);
        }
        else
            loopId = arg;
    }
    if (!loopId)
        throw new Error("inspect requires LOOP_ID");
    validateLoopId(loopId);
    const includePrompt = has(args, "--prompt");
    const json = has(args, "--json");
    const store = new FileLoopStore(getPolicy().backend.root_dir);
    if (roundText !== undefined) {
        const round = Number(roundText);
        if (!Number.isSafeInteger(round) || round < 1)
            throw new Error("--round must be a positive integer");
        const document = store.readRound(loopId, round);
        if (!document)
            throw new Error(`round not found: ${loopId}#${round}`);
        const result = includePrompt ? document : withoutPrompts(document);
        print(result, json);
        return;
    }
    const rounds = store.listRoundDocuments(loopId);
    const summary = { loopId, session: store.readSession(loopId), rounds };
    print(includePrompt ? summary : withoutPrompts(summary), json);
}
function init(args) {
    rejectUnknownFlags(args, ["--client", "--target", "--workspace", "--force", "-f"]);
    const client = option(args, "--client");
    if (!client || !["claude", "codex", "generic"].includes(client)) {
        throw new Error("init requires --client claude|codex|generic");
    }
    const force = has(args, "--force") || has(args, "-f");
    // v3.8.3: two different roots, named separately. `--target` is the skills
    // root (the skill lands in <target>/forge/SKILL.md); `--workspace` is
    // the runtime boundary (loop_policy.json lands directly in it). One flag
    // meaning both is what made `--target` ambiguous: it wrote a policy the
    // runtime would never read, because the runtime only ever reads the
    // workspace it was started in.
    const target = option(args, "--target");
    const workspace = resolve(option(args, "--workspace") ?? process.cwd());
    if (existsSync(workspace) && !statSync(workspace).isDirectory())
        throw new Error("--workspace must be a directory");
    const result = initializeClient({ client, force, target, workspace });
    if (result.installed) {
        process.stdout.write(`Installed: ${result.skillDir} (${result.files.length} file(s))\n`);
    }
    else if (result.stale) {
        // v4.0.4: an upgrade can leave an older installed copy behind. Keep the
        // default no-overwrite contract but make the contradiction visible.
        process.stdout.write(`Stale: ${result.skillDir}\n`);
        process.stdout.write("The installed Forge skill differs from this package (for example " +
            "after an upgrade).\n" +
            "Rerun with --force to refresh the package-owned skill tree; local " +
            "extra files are not overwritten by this check.\n");
    }
    else {
        process.stdout.write(`Already present: ${result.skillDir}\n`);
        process.stdout.write("Existing Forge skill left untouched; use --force to update the full skill tree.\n");
    }
    process.stdout.write("Register MCP with:\n");
    print(result.registration, typeof result.registration !== "string");
    const policyResult = writeDefaultPolicy(workspace);
    process.stdout.write(`${policyResult.created ? "Created" : "Already present"}: ${policyResult.path}\n`);
    // State the three locations plainly: which skill directory was installed,
    // where the policy the runtime will actually read lives, and the command
    // that starts the server against that workspace.
    process.stdout.write("Workspace: " + workspace + "\nStart the server with:\n  " + result.serverCommand + "\n");
}
export async function main(argv = process.argv.slice(2)) {
    const [command, ...args] = argv;
    if (!command || command === "help" || command === "--help" || command === "-h") {
        process.stdout.write(HELP);
        return;
    }
    if (command === "--version" || command === "-v") {
        process.stdout.write(`${VERSION}\n`);
        return;
    }
    if (command === "mcp") {
        rejectUnknownFlags(args, ["--workspace"]);
        const workspace = option(args, "--workspace");
        // Must happen before the server is constructed: the policy is read and
        // cached, and the store root resolved, in the SessionManager constructor.
        if (workspace)
            enterWorkspace(workspace);
        try {
            new McpServer().start();
        }
        catch (error) {
            // v3.8.3: a policy file that exists but is broken kills the server
            // before it can answer anything. Report the stable code the MCP tool
            // envelope already uses, with the path in the message, instead of the
            // bare `loopforge: <message>` the top-level handler would print.
            if (error.code === POLICY_INVALID_CODE) {
                process.stderr.write(`${POLICY_INVALID_CODE}: ${error.message}\n` +
                    "Run `loopforge doctor` for the full local readiness report.\n");
                process.exitCode = 1;
                return;
            }
            throw error;
        }
        return;
    }
    if (command === "recovery" && args[0] === "export") {
        const id = option(args, "--loop");
        const transaction = option(args, "--transaction");
        const output = option(args, "--output");
        if (!id || !transaction || !output)
            throw new Error("Expected --loop, --transaction and --output");
        print(exportRecovery(new FileLoopStore(getPolicy().backend.root_dir), id, transaction, output), has(args, "--json"));
        return;
    }
    if (command === "init")
        return init(args);
    if (command === "explain") {
        process.exitCode = explain(args);
        return;
    }
    if (command === "doctor") {
        let repeat;
        for (let i = 0; i < args.length; i++) {
            if (args[i] === "--json")
                continue;
            if (args[i] !== "--repeat-command")
                throw new Error(`unexpected doctor argument ${args[i]}`);
            if (repeat !== undefined)
                throw new Error("duplicate --repeat-command");
            repeat = option(args, "--repeat-command");
            i++;
        }
        process.exitCode = await doctor(has(args, "--json"), repeat);
        return;
    }
    if (command === "inspect")
        return inspect(args);
    throw new Error(`Unknown command: ${command}\n\n${HELP}`);
}
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
const modulePath = fileURLToPath(import.meta.url);
// npm bin links and Windows junctions can leave argv[1] pointing at an alias.
if (invokedPath === modulePath || (existsSync(invokedPath) && realpathSync(invokedPath) === modulePath)) {
    try {
        await main();
    }
    catch (error) {
        process.stderr.write(`loopforge: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}
//# sourceMappingURL=cli.js.map