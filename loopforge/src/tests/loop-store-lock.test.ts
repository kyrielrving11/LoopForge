import { spawn } from "node:child_process";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { FileLoopStore } from "../loop-store.js";
import { committedFeedbackRound } from "./_helpers.js";

const cleanup: string[] = [];

function makeRoot(): string {
  const root = join(tmpdir(), `loopforge-store-lock-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  cleanup.push(root);
  return root;
}

afterEach(() => {
  while (cleanup.length > 0) {
    rmSync(cleanup.pop()!, { recursive: true, force: true });
  }
});

function append(store: FileLoopStore): void {
  store.appendEntry(committedFeedbackRound(1, { loopId: "lock-test" }));
}

describe("FileLoopStore lock ownership", () => {
  it("does not steal an old lock from a live owner", () => {
    const root = makeRoot();
    const lockPath = join(root, ".store.lock");
    mkdirSync(lockPath);
    writeFileSync(
      join(lockPath, "owner.json"),
      JSON.stringify({ token: "live-owner", pid: process.pid }),
    );
    const old = new Date(Date.now() - 10_000);
    utimesSync(lockPath, old, old);

    assert.throws(() => append(new FileLoopStore(root)), /lock timeout/i);
    assert.equal(existsSync(lockPath), true);
    const owner = JSON.parse(readFileSync(join(lockPath, "owner.json"), "utf8"));
    assert.equal(owner.token, "live-owner");
  });

  it("recovers an old lock whose owner process is gone", () => {
    const root = makeRoot();
    const lockPath = join(root, ".store.lock");
    mkdirSync(lockPath);
    writeFileSync(
      join(lockPath, "owner.json"),
      JSON.stringify({ token: "dead-owner", pid: 2_147_483_647 }),
    );
    const old = new Date(Date.now() - 10_000);
    utimesSync(lockPath, old, old);

    const store = new FileLoopStore(root);
    append(store);
    assert.equal(existsSync(lockPath), false);
    assert.equal(store.readRound("lock-test", 1)?.round, 1);
  });

  it("reclaims a crash's lock when the restart is immediate", () => {
    // The regression this exists for: the reclaim branch required the lock to
    // be older than the wait budget allowed, so a lock left by a process that
    // died moments ago was unreclaimable and the restarted server failed
    // outright with "lock timeout" instead of recovering.
    const root = makeRoot();
    const lockPath = join(root, ".store.lock");
    mkdirSync(lockPath);
    writeFileSync(
      join(lockPath, "owner.json"),
      JSON.stringify({ token: "crashed", pid: 2_147_483_647 }),
    );
    // Died just now — far younger than a person would call "old".
    const justNow = new Date(Date.now() - 100);
    utimesSync(lockPath, justNow, justNow);

    const store = new FileLoopStore(root);
    append(store);
    assert.equal(existsSync(lockPath), false);
    assert.equal(store.readRound("lock-test", 1)?.round, 1);
  });

  it("fails closed on a lock without an owner", () => {
    const root = makeRoot();
    const lockPath = join(root, ".store.lock");
    // Crash window: the lock directory exists but owner.json was never
    // written (process killed between mkdirSync and writeFileSync).
    mkdirSync(lockPath);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);

    assert.throws(() => append(new FileLoopStore(root)), /lock timeout/i);
    assert.ok(existsSync(lockPath));
  });
});

it("competing processes reclaim a dead generation without overlapping owners", async () => {
  const root = makeRoot();
  const lock = join(root, ".store.lock");
  mkdirSync(lock);
  writeFileSync(join(lock, "owner.json"), JSON.stringify({token:"dead", pid:2147483647}));
  const moduleUrl = new URL("../loop-store.js", import.meta.url).href;
  const program = [
    "import {FileLoopStore} from " + JSON.stringify(moduleUrl),
    "import {mkdirSync, rmdirSync} from 'node:fs'",
    "const store = new FileLoopStore(process.argv[1])",
    "for(let i=0;i<4;i++) store.withLock(() => {mkdirSync(process.argv[2]); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,12); rmdirSync(process.argv[2])})",
  ].join("; ");
  await Promise.all(Array.from({length:4}, () => new Promise<void>((ok, fail) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", program, root, join(root, "exclusive")],
      {stdio:"inherit", windowsHide:true});
    child.once("error", fail);
    child.once("exit", code => code === 0 ? ok() : fail(new Error("Concurrent store writer failed: " + code)));
  })));
  assert.equal(existsSync(lock), false);
});
