import type { CommandEvidencePolicy } from "./policy.js";
export declare function probeRepeatability(command: CommandEvidencePolicy, timeoutMs: number): Promise<{
    runs: {
        status: import("./protocol.js").ObservationStatus;
        exitCode: number | null;
        signal: string | null;
        stdoutSha256: string;
        stderrSha256: string;
    }[];
    sameExit: boolean | null;
    sameOutput: boolean | null;
    workspaceChanged: (boolean | null)[];
}>;
//# sourceMappingURL=command-repeatability.d.ts.map