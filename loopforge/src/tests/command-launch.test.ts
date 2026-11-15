import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCommandLaunch } from "../command-launch.js";

const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length > 0) {
    rmSync(cleanup.pop()!, { recursive: true, force: true });
  }
});

describe("resolveCommandLaunch", () => {
  it("resolves npm/npx batch shims to their shell-free Node entry points", () => {
    const dir = mkdtempSync(join(tmpdir(), "loopforge-launch-"));
    cleanup.push(dir);
    writeFileSync(join(dir, "npm.cmd"), "@echo off\r\n");
    writeFileSync(join(dir, "npx.cmd"), "@echo off\r\n");
    writeFileSync(join(dir, "node.exe"), "");
    const npmCli = join(dir, "node_modules", "npm", "bin", "npm-cli.js");
    const npxCli = join(dir, "node_modules", "npm", "bin", "npx-cli.js");
    mkdirSync(join(dir, "node_modules", "npm", "bin"), { recursive: true });
    writeFileSync(npmCli, "");
    writeFileSync(npxCli, "");
    const env = { PATH: dir, PATHEXT: ".EXE;.CMD;.BAT" };

    const npm = resolveCommandLaunch("npm", { cwd: dir, env, platform: "win32" });
    assert.equal(npm.launchable, true);
    assert.equal(npm.runtimeExecutable, process.execPath);
    assert.deepEqual(npm.runtimeArgsPrefix, [npmCli]);
    assert.equal(npm.resolvedPath?.toLowerCase(), join(dir, "npm.cmd").toLowerCase());

    const npx = resolveCommandLaunch("npx", { cwd: dir, env, platform: "win32" });
    assert.equal(npx.launchable, true);
    assert.deepEqual(npx.runtimeArgsPrefix, [npxCli]);

    const node = resolveCommandLaunch("node", { cwd: dir, env, platform: "win32" });
    assert.equal(node.launchable, true);
    assert.equal(node.resolvedPath?.toLowerCase(), join(dir, "node.exe").toLowerCase());

    const missing = resolveCommandLaunch("missing", { cwd: dir, env, platform: "win32" });
    assert.equal(missing.launchable, false);
    assert.equal(missing.reason, "not_found");

    const relative = resolveCommandLaunch("./npm.cmd", {
      cwd: dir, env, platform: "win32",
    });
    assert.equal(relative.launchable, true);
    assert.deepEqual(relative.runtimeArgsPrefix, [npmCli]);
  });

  it("keeps unknown Windows batch shims unavailable without a shell", () => {
    const dir = mkdtempSync(join(tmpdir(), "loopforge-launch-"));
    cleanup.push(dir);
    writeFileSync(join(dir, "custom.cmd"), "@echo off\r\n");
    const result = resolveCommandLaunch("custom.cmd", {
      cwd: dir,
      env: { PATH: dir, PATHEXT: ".EXE;.CMD;.BAT" },
      platform: "win32",
    });
    assert.equal(result.launchable, false);
    assert.equal(result.reason, "windows_batch_requires_shell");
  });
});
