import { createRequire, syncBuiltinESMExports } from "node:module";

const mode = process.env.LOOPFORGE_CRASH_MODE;
if (mode) {
  const require = createRequire(import.meta.url);
  const fs = require("node:fs") as typeof import("node:fs");
  const roundPath = /[/\\]rounds[/\\]1\.json(?:\.tmp\.[0-9a-f]{8})?$/i;

  const original = fs.renameSync;
  let published = false;
  fs.renameSync = ((from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) => {
    const round = roundPath.test(String(to)) && !String(to).includes(".tmp.");
    const session = published && String(to).endsWith("session.json");
    if (session && mode === "before-session") process.exit(86);
    if (round && mode === "before-round-rename") process.exit(86);
    const work = String(from).includes("a.txt.lf-restore-");
    const index = String(from).endsWith("index.lock") && String(to).endsWith("index");
    if (work && mode === "before-work") process.exit(86);
    if (index && mode === "before-index") process.exit(86);
    original(from, to);
    if (round) published = true;
    if (session && mode === "after-session") process.exit(86);
    if (work && mode === "after-work") process.exit(86);
    if (index && mode === "after-index") process.exit(86);
    if (round && mode === "after-round-rename") process.exit(86);
  }) as typeof fs.renameSync;

  syncBuiltinESMExports();
}
