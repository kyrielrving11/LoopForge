import { spawn } from "node:child_process";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { WorkspaceMutex } from "../operation.js";

const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function runWorker(root: string, lockPath: string): Promise<void> {
  const operationUrl = pathToFileURL(resolve("dist/operation.js")).href;
  const source = [
    `import { WorkspaceMutex } from ${JSON.stringify(operationUrl)}`,
    `import { readdirSync, rmSync, writeFileSync } from 'node:fs'`,
    `import { join } from 'node:path'`,
    `const root = process.env.WORKSPACE_MUTEX_TEST_ROOT`,
    `const mutex = new WorkspaceMutex(process.env.WORKSPACE_MUTEX_TEST_LOCK)`,
    `await mutex.run(async () => {`,
    `  const marker = join(root, 'active', String(process.pid))`,
    `  writeFileSync(marker, 'active')`,
    `  await new Promise(resolve => setTimeout(resolve, 80))`,
    `  const others = readdirSync(join(root, 'active')).filter(name => name !== String(process.pid))`,
    `  if (others.length) writeFileSync(join(root, 'overlap'), others.join(','))`,
    `  rmSync(marker, { force: true })`,
    `})`,
  ].join(";\n");
  return new Promise((resolveWorker, rejectWorker) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        WORKSPACE_MUTEX_TEST_ROOT: root,
        WORKSPACE_MUTEX_TEST_LOCK: lockPath,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", rejectWorker);
    child.once("close", (code) => {
      if (code === 0) resolveWorker();
      else rejectWorker(new Error(`workspace mutex worker exited ${code}: ${stderr}`));
    });
  });
}

describe("cross-process workspace mutex", () => {
  it("renews the owner record atomically while a workspace operation is held", async () => {
    const root = mkdtempSync(join(tmpdir(), "loopforge-workspace-heartbeat-"));
    cleanup.push(root);
    const lockPath = join(root, "workspace.lock");
    const mutex = new WorkspaceMutex(lockPath);
    let release!: () => void;
    let acquired!: () => void;
    const acquiredPromise = new Promise<void>((resolveAcquired) => { acquired = resolveAcquired; });
    const hold = new Promise<void>((resolveHold) => { release = resolveHold; });
    const running = mutex.run(async () => {
      acquired();
      await hold;
    });
    await acquiredPromise;
    const ownerPath = join(lockPath, "owner.json");
    const initial = JSON.parse(readFileSync(ownerPath, "utf8")) as { token: string; expiresAt: number };
    try {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 5_250));
      const renewed = JSON.parse(readFileSync(ownerPath, "utf8")) as { token: string; expiresAt: number };
      assert.equal(renewed.token, initial.token);
      assert.ok(renewed.expiresAt > initial.expiresAt, "the lease heartbeat extends its expiry");
    } finally {
      release();
      await running;
    }
  });

  it("reclaims one dead generation without overlapping new owners", async () => {
    const root = mkdtempSync(join(tmpdir(), "loopforge-workspace-lock-"));
    cleanup.push(root);
    const lockPath = join(root, "workspace.lock");
    mkdirSync(lockPath);
    mkdirSync(join(root, "active"));
    writeFileSync(join(lockPath, "owner.json"), JSON.stringify({
      pid: 2_147_483_647,
      token: "stale-owner-token",
      expiresAt: Date.now() - 1,
    }));

    await Promise.all(Array.from({ length: 6 }, () => runWorker(root, lockPath)));
    assert.equal(existsSync(join(root, "overlap")), false,
      "only one process may own the workspace at a time");
    assert.ok(
      readFileSync(join(root, "workspace.lock.reaped-stale-owner-token", "owner.json"), "utf8"),
      "the reclaimed generation remains fenced from stale contenders",
    );
  });
});
