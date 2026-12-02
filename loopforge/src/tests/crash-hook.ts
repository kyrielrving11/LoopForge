import { createRequire, syncBuiltinESMExports } from "node:module";

const mode = process.env.LOOPFORGE_CRASH_MODE;
if (mode === "before-round-rename" || mode === "after-round-rename") {
  const require = createRequire(import.meta.url);
  const fs = require("node:fs") as typeof import("node:fs");
  const roundPath = /[/\\]rounds[/\\]1\.json(?:\.tmp\.[0-9a-f]{8})?$/i;

  if (mode === "before-round-rename") {
    const original = fs.writeFileSync;
    fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
      const result = Reflect.apply(original, fs, args);
      if (roundPath.test(String(args[0])) && String(args[0]).includes(".tmp.")) {
        process.exit(86);
      }
      return result;
    }) as typeof fs.writeFileSync;
  } else {
    const original = fs.renameSync;
    fs.renameSync = ((oldPath: Parameters<typeof fs.renameSync>[0], newPath: Parameters<typeof fs.renameSync>[1]) => {
      const result = original(oldPath, newPath);
      if (roundPath.test(String(newPath)) && !String(newPath).includes(".tmp.")) {
        process.exit(86);
      }
      return result;
    }) as typeof fs.renameSync;
  }

  syncBuiltinESMExports();
}
