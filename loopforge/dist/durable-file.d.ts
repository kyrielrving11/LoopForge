export declare function syncDirectory(path: string): void;
/** Retry only publication, never replay the transaction after a directory sync failure. */
export declare function publishFile(temp: string, path: string, immutable?: boolean): void;
export declare function atomicWriteFile(path: string, content: string | Buffer, immutable?: boolean): void;
//# sourceMappingURL=durable-file.d.ts.map