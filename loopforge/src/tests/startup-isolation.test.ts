/** v4.1.7 — startup and view=all isolate unreadable loops.
 *
 *  A legacy or corrupt loop directory is reported, never migrated, and never
 *  prevents the readable loops from starting or listing.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FileLoopStore } from "../loop-store.js";
import { SessionManager } from "../mcp/session.js";
import { TOOL_HANDLERS } from "../mcp/tools.js";
import { VaultSessionStateStore } from "../storage.js";
import { resetPolicy } from "../policy.js";
import { committedFeedbackRound } from "./_helpers.js";

function loopDir(root: string, loopId: string): string {
  return join(root, "loops", createHash("sha256").update(loopId).digest("hex"));
}

describe("startup isolation", () => {
  it("starts and lists readable loops while reporting legacy and corrupt ones", async () => {
    resetPolicy();
    const root = mkdtempSync(join(tmpdir(), "loopforge-isolation-"));
    try {
      const store = new FileLoopStore(root);

      // Readable loop with a committed round and a running session.
      store.appendEntry(committedFeedbackRound(1, { loopId: "modern" }));
      new VaultSessionStateStore(store).save({
        task_id: "loop:modern:session",
        task_type: "session_state",
        loop_id: "modern",
        loop_lineage: { status: "running", current_round: 1 },
      }, {
        expectedLease: { ownerId: `${process.pid}:isolation`, leaseEpoch: 0 },
        expectAbsent: true,
      });

      // A current-schema directory with an unreadable session is isolated too.
      const broken = "broken-session";
      store.appendEntry(committedFeedbackRound(1, { loopId: broken }));
      writeFileSync(join(loopDir(root, broken), "session.json"), "{", "utf8");

      // A v1 loop directory.
      const legacyDir = loopDir(root, "legacy-loop");
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(join(legacyDir, "metadata.json"), JSON.stringify({
        schemaVersion: 1,
        loopId: "legacy-loop",
      }), "utf8");

      // A corrupt directory: metadata is not an object.
      const corruptDir = loopDir(root, "corrupt-loop");
      mkdirSync(corruptDir, { recursive: true });
      writeFileSync(join(corruptDir, "metadata.json"), "null", "utf8");

      const mgr = new SessionManager(store);
      try {
        assert.doesNotThrow(() => mgr.autoResumeAll(),
          "one unreadable loop never aborts the startup scan");
        const all = await TOOL_HANDLERS.loopforge_status(mgr, { view: "all" });
        const sessions = all.sessions as Array<{ loopId: string }>;
        assert.ok(sessions.some((session) => session.loopId === "modern"),
          "the readable loop is listed");
        const unreadable = all.unreadableLoops as Array<{
          loopId: string | null; reason: string; storeVersion: number | null;
        }>;
        assert.deepEqual(
          unreadable.map((loop) => [loop.loopId, loop.reason, loop.storeVersion])
            .sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
          [
            ["broken-session", "corrupt", 2],
            ["legacy-loop", "legacy_store", 1],
            // A metadata document that is not even an object carries no
            // identity to report; the directory hash still names it.
            [null, "corrupt", null],
          ],
        );
      } finally {
        mgr.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      resetPolicy();
    }
  });
});
