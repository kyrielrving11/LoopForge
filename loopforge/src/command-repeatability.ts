/** Explicit local diagnostic only. No history writes, policy changes or
 *  command-result reuse. The two executions have the same logical scope. */
import { randomUUID } from "node:crypto";
import { CommandEvidenceProvider } from "./evidence-provider.js";
import { captureBoundary } from "./git-boundary.js";
import { boundaryObjectFromCapture, workspaceBoundaryHash } from "./workspace-boundary.js";
import { WorkspaceMutex } from "./operation.js";
import { runtimeWorkspacePaths } from "./policy.js";
import type { CommandEvidencePolicy } from "./policy.js";

export async function probeRepeatability(command: CommandEvidencePolicy, timeoutMs: number) {
  const paths = runtimeWorkspacePaths(process.cwd());
  // One lease covers both executions and all three observations. A restore
  // or checkpoint from another LoopForge process cannot split the pair.
  return WorkspaceMutex.forStateDirectory(paths.stateDir).run(() =>
    observePair(command, timeoutMs, paths));
}

async function observePair(
  command: CommandEvidencePolicy,
  timeoutMs: number,
  { workspace: cwd, exclude }: ReturnType<typeof runtimeWorkspacePaths>,
) {
  const provider = new CommandEvidenceProvider(command);
  const loopId = `doctor-${randomUUID()}`;
  const boundary = async () => {
    const result = await captureBoundary({ cwd, timeoutMs, exclude });
    return result.ok ? workspaceBoundaryHash(boundaryObjectFromCapture(result.boundary)) : null;
  };
  const run = async () => {
    const observation = await provider.capture({
      signal: new AbortController().signal, timeoutMs, cwd, phase: "after",
      loopId, verificationScope: { branchId: "probe", round: 1, attempt: 1 },
    });
    if (!observation) throw new Error("after-phase command returned no observation");
    const { exitCode, signal, stdoutSha256, stderrSha256 } = observation.data;
    return { status: observation.status, exitCode, signal, stdoutSha256, stderrSha256 };
  };
  const before = await boundary();
  const first = await run();
  const middle = await boundary();
  // A timed-out child may still be shutting down. Do not overlap it.
  const second = first.exitCode === null ? null : await run();
  const after = second ? await boundary() : null;
  const changed = (a: string | null, b: string | null) =>
    a === null || b === null ? null : a !== b;
  const comparable = second !== null && second.exitCode !== null;
  return {
    runs: second ? [first, second] : [first],
    sameExit: comparable ? first.exitCode === second.exitCode && first.status === second.status : null,
    sameOutput: comparable ? first.stdoutSha256 === second.stdoutSha256 &&
      first.stderrSha256 === second.stderrSha256 : null,
    workspaceChanged: [changed(before, middle), changed(middle, after)],
  };
}
