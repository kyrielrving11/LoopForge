/** v4.1.7 — a reader racing a writer never observes a torn history.
 *
 *  A separate process appends rounds continuously (each commit publishes one
 *  immutable segment and atomically replaces the directory). Every read in
 *  this process must be a consistent prefix; the final read must equal a cold
 *  read after the writer exits.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FileLoopStore, StorageCorruptionError, type VaultEntry } from "../loop-store.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const STORE_URL = pathToFileURL(resolve(HERE, "..", "loop-store.js")).href;
const HELPERS_URL = pathToFileURL(resolve(HERE, "_helpers.js")).href;

const ROUNDS = 30;

function feedbackRounds(store: FileLoopStore, loopId: string): number[] {
  return entryRounds(store.listEntries(loopId));
}

function entryRounds(entries: VaultEntry[]): number[] {
  return entries
    .filter((entry) => entry.task_type === "feedback")
    .map((entry) => Number(
      (entry.loop_lineage as { round?: unknown } | undefined)?.round,
    ))
    .sort((left, right) => left - right);
}

describe("concurrent segment reads and writes", () => {
  it("a reader only ever sees a consistent prefix while another process commits", async () => {
    const root = mkdtempSync(join(tmpdir(), "loopforge-concurrent-"));
    try {
      const loopId = "concurrent-loop";
      const writerCode = `
        const { FileLoopStore } = await import(${JSON.stringify(STORE_URL)});
        const { committedFeedbackRound } = await import(${JSON.stringify(HELPERS_URL)});
        const store = new FileLoopStore(${JSON.stringify(root)});
        for (let round = 1; round <= ${ROUNDS}; round++) {
          store.appendEntry(committedFeedbackRound(round, { loopId: ${JSON.stringify(loopId)} }));
        }
        console.log("WRITER_DONE");
      `;
      const writer = spawn(
        process.execPath,
        ["--input-type=module", "-e", writerCode],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let writerDone = false;
      let writerStderr = "";
      writer.stderr?.on("data", (chunk) => { writerStderr += String(chunk); });
      const exited = new Promise<number | null>((resolveExit) => {
        writer.once("exit", (code) => {
          writerDone = true;
          resolveExit(code);
        });
      });
      const reader = new FileLoopStore(root);
      let reads = 0;
      for (;;) {
        try {
          const rounds = feedbackRounds(reader, loopId);
          reads++;
          const expected = Array.from({ length: rounds.length }, (_, index) =>
            index + 1);
          assert.deepEqual(rounds, expected,
            "every observed history is a dense prefix, never a torn window");
        } catch (error) {
          // A directory that changed under the reader may honestly report an
          // unstable read after three attempts; it must never return torn
          // data instead.
          assert.ok(
            error instanceof StorageCorruptionError &&
            error.kind === "read_unstable",
            `unexpected reader error: ${String(error)}`,
          );
        }
        if (writerDone) break;
        // A realistic poll cadence: holding the directory open in a tight loop
        // would starve the writer's rename on Windows (EPERM), which is a
        // platform I/O limit, not a torn history.
        await new Promise((resolveTick) => setTimeout(resolveTick, 5));
      }
      assert.equal(await exited, 0,
        `the writer process succeeded (stderr: ${writerStderr})`);
      assert.ok(reads > 0, "the reader actually raced the writer");

      const warm = reader.listEntries(loopId);
      const cold = new FileLoopStore(root).listEntries(loopId);
      assert.deepEqual(warm, cold, "the final warm read equals a cold read");
      assert.deepEqual(
        entryRounds(cold),
        Array.from({ length: ROUNDS }, (_, index) => index + 1),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
