import { type GitIndexObject } from "./protocol.js";
import type { BoundaryMaterializer } from "./git-boundary.js";
export declare const digest: (bytes: Buffer | string) => string;
export declare function gitBranch(cwd: string): string | null;
export declare function indexEntries(cwd: string, index?: string): GitIndexObject["entries"];
export declare function sameIndex(a: GitIndexObject["entries"], b: GitIndexObject["entries"]): boolean;
export declare function stageBlob(store: BoundaryMaterializer, bytes: Buffer): string;
export declare function captureIndex(cwd: string, store: BoundaryMaterializer, all: boolean): GitIndexObject;
export declare function saveIndex(root: string, index: GitIndexObject): string;
export declare function readIndex(root: string, hash: string): GitIndexObject;
export declare function cleanBytes(cwd: string, entry: GitIndexObject["entries"][number], hash: string): Buffer;
export declare function gitIndexPath(cwd: string): string;
export declare function prepareIndex(cwd: string, target: GitIndexObject, readBlob: (hash: string) => Buffer): Buffer;
export declare function installIndex(cwd: string, prepared: Buffer, previous: GitIndexObject["entries"]): void;
//# sourceMappingURL=git-index.d.ts.map