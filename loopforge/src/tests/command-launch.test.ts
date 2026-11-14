import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  it("reports a Windows batch shim as not launchable without executing it", () => {
    const dir = mkdtempSync(join(tmpdir(), "loopforge-launch-"));
    cleanup.push(dir);
    writeFileSync(join(dir, "npm.cmd"), "@echo off\r\n");
    writeFileSync(join(dir, "node.exe"), "");
    const env = { PATH: dir, PATHEXT: ".EXE;.CMD;.BAT" };

    const npm = resolveCommandLaunch("npm", { cwd: dir, env, platform: "win32" });
    assert.equal(npm.launchable, false);
    assert.equal(npm.reason, "windows_batch_requires_shell");
    assert.equal(npm.resolvedPath?.toLowerCase(), join(dir, "npm.cmd").toLowerCase());

    const node = resolveCommandLaunch("node", { cwd: dir, env, platform: "win32" });
    assert.equal(node.launchable, true);
    assert.equal(node.resolvedPath?.toLowerCase(), join(dir, "node.exe").toLowerCase());

    const missing = resolveCommandLaunch("missing", { cwd: dir, env, platform: "win32" });
    assert.equal(missing.launchable, false);
    assert.equal(missing.reason, "not_found");

    const relative = resolveCommandLaunch("./npm.cmd", {
      cwd: dir, env, platform: "win32",
    });
    assert.equal(relative.launchable, false);
    assert.equal(relative.reason, "windows_batch_requires_shell");
  });
});
