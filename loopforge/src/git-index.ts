import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync, renameSync, openSync, closeSync, fsyncSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { GIT_INDEX_SCHEMA_VERSION, type GitIndexObject } from "./protocol.js";
import type { BoundaryMaterializer } from "./git-boundary.js";
import { atomicWriteFile, syncDirectory } from "./durable-file.js";

export const digest = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
function git(cwd: string, args: string[], input?: string | Buffer, index?: string): Buffer {
  return execFileSync("git", args, {
    cwd, input, timeout: 60000, windowsHide: true, maxBuffer: 256 * 1024 * 1024,
    stdio: ["pipe","pipe","pipe"],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...(index ? { GIT_INDEX_FILE: index } : {}) },
  });
}

export function gitBranch(cwd: string): string | null {
  const result = spawnSync("git", ["symbolic-ref","-q","HEAD"], { cwd, windowsHide: true, timeout: 10000 });
  if (result.status === 1) return null;
  const branch = result.stdout?.toString().trim();
  if (result.status !== 0 || !branch?.startsWith("refs/heads/")) throw new Error("Cannot identify Git branch");
  return branch;
}

export function indexEntries(cwd: string, index?: string): GitIndexObject["entries"] {
  const lines = git(cwd, ["ls-files","--stage","-z"], undefined, index).toString().split("\0").filter(Boolean);
  return lines.map(line => {
    const match = /^(100644|100755|120000) ([0-9a-f]{40}|[0-9a-f]{64}) 0\t(.+)$/s.exec(line);
    if (!match || line.includes("\uFFFD")) throw new Error("Unsupported Git index entry");
    return { mode: match[1]!, oid: match[2]!, path: match[3]! };
  });
}

export function sameIndex(a: GitIndexObject["entries"], b: GitIndexObject["entries"]): boolean {
  return a.length === b.length && a.every((x,i) => x.path === b[i]!.path && x.oid === b[i]!.oid && x.mode === b[i]!.mode);
}

export function stageBlob(store: BoundaryMaterializer, bytes: Buffer): string {
  const hash = digest(bytes);
  if (!store.hasBlob(hash)) {
    const temp = store.tempPath();
    try {
      writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
      store.commitBlob(hash, temp);
    } finally { store.discardTemp(temp); }
  }
  return hash;
}

export function captureIndex(cwd: string, store: BoundaryMaterializer, all: boolean): GitIndexObject {
  const branch = gitBranch(cwd);
  if (git(cwd, ["rev-parse", "--show-prefix"]).toString().trim()) throw new Error("Checkpoint requires the repository root");
  const entries = indexEntries(cwd);
  const staged = new Set(git(cwd, ["diff","--cached","--no-renames","--name-only","-z"]).toString().split("\0"));
  if (git(cwd, ["diff","--diff-filter=A","--name-only","-z"]).length) throw new Error("Intent-to-add index");
  const needed = entries.filter(e => all || staged.has(e.path));
  // Batch reads avoid starting one process per tracked file on a large backup.
  for (let start = 0; start < needed.length; start += 128) {
    const batch = needed.slice(start, start + 128);
    const data = git(cwd, ["cat-file", "--batch"], batch.map(e => e.oid + "\n").join(""));
    let cursor = 0;
    for (const entry of batch) {
      const end = data.indexOf(10, cursor);
      const [oid, kind, size] = data.toString("ascii", cursor, end).split(" ");
      cursor = end + 1;
      if (oid !== entry.oid || kind !== "blob" || !Number.isSafeInteger(Number(size)) ||
          cursor + Number(size) >= data.length) throw new Error("Incomplete staged blob: " + entry.path);
      entry.blob = stageBlob(store, data.subarray(cursor, cursor + Number(size)));
      cursor += Number(size) + 1;
    }
  }
  return { schemaVersion: GIT_INDEX_SCHEMA_VERSION, branch, entries };
}

export function saveIndex(root: string, index: GitIndexObject): string {
  const text = JSON.stringify(index);
  const hash = digest(text);
  const file = resolve(root, "indexes", hash + ".json");
  if (!existsSync(file)) atomicWriteFile(file, text, true);
  else if (digest(readFileSync(file)) !== hash) throw new Error("Corrupt index object");
  return hash;
}

export function readIndex(root: string, hash: string): GitIndexObject {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid index hash");
  const bytes = readFileSync(resolve(root, "indexes", hash + ".json"));
  if (digest(bytes) !== hash) throw new Error("Corrupt index object");
  const obj: GitIndexObject = JSON.parse(bytes.toString());
  if (obj.schemaVersion !== GIT_INDEX_SCHEMA_VERSION || !Array.isArray(obj.entries)) throw new Error("Unsupported index object");
  for (const e of obj.entries) {
    if (!/^(100644|100755|120000)$/.test(e.mode) || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(e.oid) ||
        !e.path || /[\0\\]/.test(e.path) || e.path.split("/").some(p => !p || /^(\.|\.\.|\.git)$/i.test(p)) ||
        (e.blob !== undefined && !/^[0-9a-f]{64}$/.test(e.blob))) throw new Error("Invalid index entry");
  }
  return obj;
}

export function cleanBytes(cwd: string, entry: GitIndexObject["entries"][number], hash: string): Buffer {
  // A file can be clean before its first checkout with core.autocrlf enabled.
  const raw = git(cwd, ["cat-file", "blob", entry.oid]);
  if (entry.mode === "120000" || digest(raw) === hash) return raw;
  return git(cwd, ["cat-file", "--filters", "--path=" + entry.path, entry.oid]);
}

export function gitIndexPath(cwd: string): string {
  return resolve(cwd, git(cwd, ["rev-parse", "--git-path", "index"]).toString().trimEnd());
}

export function prepareIndex(cwd: string, target: GitIndexObject,
  readBlob: (hash: string) => Buffer): Buffer {
  const path = gitIndexPath(cwd);
  const temp = path + ".lf-" + randomUUID();
  if (existsSync(path + ".lock")) throw new Error("Git index is locked");
  try {
    for (const entry of target.entries) {
      if (!entry.blob) continue;
      const oid = git(cwd, ["hash-object","-w","--stdin"], readBlob(entry.blob)).toString().trim();
      if (oid !== entry.oid) throw new Error("Staged blob identity mismatch");
    }
    git(cwd, ["read-tree","--empty"], undefined, temp);
    if (target.entries.length) git(cwd, ["update-index","-z","--index-info"],
      target.entries.map(e => e.mode + " " + e.oid + "\t" + e.path + "\0").join(""), temp);
    if (!sameIndex(indexEntries(cwd, temp), target.entries)) throw new Error("Prepared index mismatch");
    return readFileSync(temp);
  } finally { rmSync(temp, { force: true }); }
}

export function installIndex(cwd: string, prepared: Buffer, previous: GitIndexObject["entries"]): void {
  const path = gitIndexPath(cwd);
  const lock = path + ".lock";
  const fd = openSync(lock, "wx", 0o600);
  try {
    try {
      if (!sameIndex(indexEntries(cwd), previous)) throw new Error("Index changed during restore");
      writeFileSync(fd, prepared);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(lock, path);
  } catch (error) { rmSync(lock, { force: true }); throw error; }
  syncDirectory(dirname(path));
}
