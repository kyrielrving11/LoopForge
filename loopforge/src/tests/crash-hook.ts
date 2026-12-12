import { createRequire, syncBuiltinESMExports } from "node:module";

const mode = process.env.LOOPFORGE_CRASH_MODE;
if (mode === "before-round-rename" || mode === "after-round-rename") {
  const require = createRequire(import.meta.url);
  const fs = require("node:fs") as typeof import("node:fs");
  const roundPath = /[/\\]rounds[/\\]1\.json(?:\.tmp\.[0-9a-f]{8})?$/i;

  const original = fs.renameSync;
  fs.renameSync = ((from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) => {
    const round = roundPath.test(String(to)) && !String(to).includes(".tmp.");
    if (round && mode === "before-round-rename") process.exit(86);
    original(from, to);
    if (round && mode === "after-round-rename") process.exit(86);
  }) as typeof fs.renameSync;

  syncBuiltinESMExports();
}
