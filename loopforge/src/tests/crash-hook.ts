import { createRequire, syncBuiltinESMExports } from "node:module";
import { readFileSync } from "node:fs";

const mode = process.env.LOOPFORGE_CRASH_MODE;
if (mode) {
  const require = createRequire(import.meta.url);
  const fs = require("node:fs") as typeof import("node:fs");

  /** Loop Store v2 publication points. A round commit publishes one immutable
   *  segment (linkSync) and then atomically replaces metadata.json. The hook
   *  recognizes the DIRECTORY publication by content (the temp JSON carries a
   *  non-empty `rounds` array). Session writes are content-classified too:
   *  `before/after-session` fire only when `round_snapshot.round` advanced
   *  (lease renewals rewrite the same round), and `dream-after-save` fires on
   *  a save whose held snapshot carries dreams. Everything here is test
   *  instrumentation; no production code reads these modes. */
  const readJson = (path: string): Record<string, unknown> | null => {
    try {
      const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
      return typeof value === "object" && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
    } catch {
      return null;
    }
  };
  const roundDirectory = (to: string, from: string): boolean => {
    if (!to.endsWith("metadata.json") || !from.includes(".tmp.")) return false;
    const raw = readJson(from);
    return Array.isArray(raw?.rounds) && raw.rounds.length > 0;
  };
  const sessionFacts = (from: string): {
    advanced: boolean;
    dreams: boolean;
    round: number | null;
  } => {
    const raw = readJson(from);
    const entry = raw?.entry as Record<string, unknown> | undefined;
    const lineage = entry?.loop_lineage as Record<string, unknown> | undefined;
    const snapshot = lineage?.round_snapshot as Record<string, unknown> | undefined;
    const round = snapshot?.round;
    const dreams = snapshot?.dreams;
    return {
      advanced: typeof round === "number" && round > lastSessionRound,
      dreams: Array.isArray(dreams) && dreams.length > 0,
      round: typeof round === "number" ? round : null,
    };
  };

  let published = false;
  let lastSessionRound = -1;
  const originalRename = fs.renameSync;
  const originalLink = fs.linkSync;
  const originalUnlink = fs.unlinkSync;
  const originalRm = fs.rmSync;
  const segmentPath = (path: string): boolean =>
    /[/\\]history[/\\](rounds|governance)[/\\]/.test(path);
  const historySegmentFile = (path: string): boolean =>
    /[/\\]history[/\\]rounds[/\\][0-9a-f]{64}\.json$/.test(path);

  fs.linkSync = ((from: Parameters<typeof fs.linkSync>[0], to: Parameters<typeof fs.linkSync>[1]) => {
    const segment = segmentPath(String(to));
    if (segment && mode === "before-segment-link") process.exit(86);
    originalLink(from, to);
    if (segment && mode === "after-segment-link") process.exit(86);
  }) as typeof fs.linkSync;

  fs.unlinkSync = ((path: Parameters<typeof fs.unlinkSync>[0]) => {
    if (historySegmentFile(String(path)) && mode === "during-gc") process.exit(86);
    return originalUnlink(path);
  }) as typeof fs.unlinkSync;

  // The store's garbage collection removes files with rmSync.
  fs.rmSync = ((path: Parameters<typeof fs.rmSync>[0], options?: Parameters<typeof fs.rmSync>[1]) => {
    if (historySegmentFile(String(path)) && mode === "during-gc") process.exit(86);
    return originalRm(path, options);
  }) as typeof fs.rmSync;

  fs.renameSync = ((from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) => {
    const toName = String(to);
    const round = roundDirectory(toName, String(from));
    const session = toName.endsWith("session.json");
    const facts = session
      ? sessionFacts(String(from))
      : { advanced: false, dreams: false, round: null };
    const sessionAdvance = published && facts.advanced;
    const stateFile = published && toName.endsWith("-state.md");
    if (sessionAdvance && mode === "before-session") process.exit(86);
    if (round && mode === "before-round-rename") process.exit(86);
    if (stateFile && mode === "before-state-file") process.exit(86);
    const work = String(from).includes("a.txt.lf-restore-");
    const index = String(from).endsWith("index.lock") && toName.endsWith("index");
    if (work && mode === "before-work") process.exit(86);
    if (index && mode === "before-index") process.exit(86);
    originalRename(from, to);
    if (session && facts.round !== null) lastSessionRound = facts.round;
    if (round) published = true;
    if (sessionAdvance && mode === "after-session") process.exit(86);
    if (session && facts.dreams && mode === "dream-after-save") process.exit(86);
    if (work && mode === "after-work") process.exit(86);
    if (index && mode === "after-index") process.exit(86);
    if (round && mode === "after-round-rename") process.exit(86);
  }) as typeof fs.renameSync;

  syncBuiltinESMExports();
}
