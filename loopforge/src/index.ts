/** LoopForge — Cognitive State Runtime for AI coding agents.
 *
 * TypeScript reference implementation. Version is single-sourced from
 * package.json (see src/version.ts).
 *
 * Usage:
 *   import { LoopForgeEngine, ReplayBackend, compileLoop } from "loopforge";
 *
 *   // As a library
 *   const engine = createEngine();
 *   const response = engine.invokeLoopCompile(request);
 *
 *   // MCP server (primary integration path)
 *   import { McpServer, SessionManager } from "loopforge";
 *   const server = new McpServer();
 *   server.start();
 */

// Protocol types
export {
  AgentStatus,
  makeLoopObjective,
  makeLoopRoundResult,
  makeLoopCompileRequest,
  makeLoopCompileResponse,
  makeVerificationFlag,
  makeEnforcementResult,
  makeConstraintMeta,
} from "./protocol.js";

export type {
  HistoryFilter,
  SelfEvaluation,
  LoopObjective,
  LoopRoundResult,
  LoopCompileRequest,
  LoopCompileResponse,
  WorkerResult,
  VerificationFlag,
  EnforcementResult,
  ConstraintMeta,
  PromptArtifact,
  PromptContextMode,
  PromptContextReason,
  PromptCoverage,
  CompiledRoundFacts,
  LoopMemoryEntry,
  LoopMemoryPatch,
  LoopMemoryView,
  LoopMemoryViewEntry,
  LoopMemoryEffect,
  MemoryVersion,
  MemoryWatch,
  MemoryWatchOp,
  RoundDecision,
  TerminalPatch,
  ProgressCoverage,
  SubmissionDiagnostic,
  SubmissionDiagnosticHandling,
  SubmissionHandle,
  SubmissionReceipt,
  SubmissionReportHandling,
  CheckpointRef,
  CheckpointRole,
  WorkspaceCheckpointManifest,
  RecoveryTarget,
  EvidencePosture,
} from "./protocol.js";

// Evidence posture (v4.0.3)
export {
  deriveEvidencePosture,
  rollbackEvidencePosture,
  EVIDENCE_POSTURE_CAPS,
} from "./evidence-posture.js";
export type { EvidencePostureInput } from "./evidence-posture.js";

// Policy
export {
  getPolicy,
  loadPolicy,
  resetPolicy,
  DEFAULT_POLICY,
  writeStateFile,
} from "./policy.js";

export type {
  LoopPolicy,
  EnginePolicy,
  BackendPolicy,
  PromptPolicy,
  StateFilePolicy,
  EvidencePolicy,
  CommandEvidencePolicy,
  McpPolicy,
} from "./policy.js";

// Durable store
export {
  FileLoopStore,
  LOOP_STORE_SCHEMA_VERSION,
} from "./loop-store.js";
export type {
  LoopStore,
  LoopListing,
  LoopSessionDocument,
  LoopRoundDocument,
  UnreadableLoop,
  VaultEntry,
} from "./loop-store.js";

// Loop Compiler
export {
  compileLoop,
  computeGoalTextHash,
  deriveGoalId,
  getPreviousRound,
} from "./loop-compiler.js";

// Submission channel (v3.9.1)
export {
  allFieldGuidePaths,
  fieldGuide,
  fieldGuideDescription,
  renderSelfEvalBlock,
  renderSubmitLine,
} from "./submission-guidance.js";
export type {
  FieldGuide,
} from "./submission-guidance.js";
export {
  deriveCommittedSubmissionView,
  deriveSubmissionReceipt,
} from "./submission-receipt.js";
export type {
  ReceiptInput,
} from "./submission-receipt.js";

// Replay
export { ReplayBackend } from "./replay.js";

// Engine
export {
  LoopForgeEngine,
  createEngine,
} from "./engine.js";
export {
  buildSelfEvaluation,
  parseWorkerResults,
} from "./self-eval.js";


export type { StopReason } from "./protocol.js";

// MCP (v1.3)
export { McpServer } from "./mcp/server.js";
export type {
  TrustedInput, SourceKey, ReceivedInput, InputRelation, RoundSources, IntakeReceipt,
  InitialExcerpt, ComparisonBasis, ToolObservation,
} from "./protocol.js";
export { SessionManager } from "./mcp/session.js";
export type {
  McpSession,
  McpSessionSummary,
  DreamOutcome,
} from "./mcp/session.js";
export type {
  InvocationInputs,
  ResumeInputs,
  StartInput,
} from "./mcp/round-lifecycle.js";
// EvidenceProvider (v1.18 / v3.8: machine observations)
export {
  EvidenceCollector,
  GitEvidenceProvider,
  CommandEvidenceProvider,
  registerEvidenceProvider,
  unregisterEvidenceProvider,
  isProviderRegistered,
  deriveObservationDeltas,
  gitDeltaState,
  observationVersionIssue,
  expectedObservationSchemaVersion,
  coverageKey,
} from "./evidence-provider.js";
export type {
  EvidenceProvider,
  EvidenceCaptureContext,
  EvidenceCaptureResult,
  EvidenceCollectOptions,
  EvidenceProviderFactory,
  ObservationDelta,
  ObservationProgress,
  ObservationVersionIssue,
  GitDeltaState,
} from "./evidence-provider.js";
export {
  deriveRoundProgress,
  GIT_WORKSPACE_COVERAGE,
} from "./progress.js";
export type { RoundProgress } from "./progress.js";

// Structured tracing and policy effectiveness metrics (v1.20)
export {
  logEvent,
} from "./observability.js";
export type {
  LogEventData,
} from "./observability.js";
export {
  PolicyMetricsCollector,
  policyMetrics,
  getPolicyMetrics,
  resetPolicyMetrics,
} from "./policy-metrics.js";
export type {
  LoopMemoryMetrics,
  PolicyMetricsSnapshot,
} from "./policy-metrics.js";

// Unified round transaction (v1.19)
export {
  ROUND_TRANSACTION_SCHEMA_VERSION,
  RoundTransactionCoordinator,
  makeRoundId,
  prepareRoundTransaction,
  parseRoundTransactionSnapshot,
} from "./round-transaction.js";
export type {
  RoundTransactionPhase,
  RoundTransactionSnapshot,
  RoundTransactionInput,
  RoundTransactionOutcome,
  RetryContext,
} from "./round-transaction.js";

// Workspace checkpoints and restore (v3.9.8)
export {
  FileWorkspaceCheckpointStore,
  buildCheckpointRef,
  checkpointContentHash,
  deriveCheckpointId,
  parseCheckpointManifest,
  CHECKPOINT_SCHEMA_VERSION,
} from "./workspace-checkpoint.js";
export {
  executeRestore,
  preflightRestore,
} from "./workspace-restore.js";
export type {
  RestorePreflight,
  RestoreResult,
} from "./workspace-restore.js";
export { captureBoundary } from "./git-boundary.js";
export type {
  BoundaryCapture,
  BoundaryMaterializer,
  GitCaptureResult,
  GitFileState,
  GitTrackedEntry,
} from "./git-boundary.js";

// Content-addressed workspace boundaries (v4.1.0)
export {
  BOUNDARY_CACHE_MAX_BYTES,
  BOUNDARY_CACHE_MAX_OBJECTS,
  BoundaryCorruptionError,
  BoundaryTooLargeError,
  BoundaryUnavailableError,
  FileWorkspaceBoundaryStore,
  WORKSPACE_BOUNDARY_MAX_BYTES,
  boundaryFingerprintMap,
  boundaryObjectFromCapture,
  clearWorkspaceBoundaryCache,
  parseBoundaryObject,
  workspaceBoundaryHash,
} from "./workspace-boundary.js";
export type {
  BoundaryObjectStore,
  BoundaryResolver,
} from "./workspace-boundary.js";
export { encodeRoundTransactionSnapshot } from "./boundary-codec.js";
export type { BoundaryPut } from "./boundary-codec.js";
