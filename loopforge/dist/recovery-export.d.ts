import { FileLoopStore } from "./loop-store.js";
/** Only an existing committed directive can expose a backup. Never install it in a repository. */
export declare function exportRecovery(store: FileLoopStore, loopId: string, transaction: string, output: string): {
    output: string;
    transaction: string;
    files: number;
};
//# sourceMappingURL=recovery-export.d.ts.map