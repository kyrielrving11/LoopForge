/** v4.0.4 / v4.0.6: the ONE presentation of a round's result facts.
 *
 *  Three kinds of facts stay separate and always appear in this order:
 *    1. Agent report   — what the Agent claimed (never machine evidence).
 *    2. LoopForge decision — the disposition and the loop terminal reason.
 *    3. Machine evidence — the persisted EvidencePosture, rendered by the
 *       single `formatEvidencePostureLines` renderer.
 *
 *  This module derives nothing. It formats facts that were already committed
 *  or are already computed by the runtime; it never re-derives `completed`,
 *  `machineBackedSuccess` or a "conflict"/"verdict" boolean.
 */

import type {
  EvidencePosture,
  RoundDecision,
  StopReason,
} from "./protocol.js";
import { formatEvidencePostureLines } from "./evidence-posture-view.js";

export interface ResultFacts {
  /** null = a rollback directive or no evaluation: there is no Agent report. */
  agent: {
    decision: RoundDecision | null;
    /** The Agent's blocker text; required by the boundary when blocked, null
     *  when the round declared none. */
    blocker: string | null;
  } | null;
  loopforge: {
    action: "continue" | "stop" | "reject" | "recovery";
    loopStopReason: StopReason | null;
    enforcementReason: string | null;
  };
  machine: {
    posture: EvidencePosture | null;
    /** false = a transient rejected/terminated attempt, not committed history. */
    committed: boolean;
  };
}

/** Neutral fact statements. They describe the committed trigger; they never
 *  restate "task success". */
const LOOP_STOP_REASON_FACTS: Record<StopReason, string> = {
  completed:
    "Agent declared completion. No required after-command contradicted it.",
  blocked: "Agent declared a blocked stop.",
  stalled: "The next prompt could not be compiled; call loopforge_resume to retry.",
  cancelled: "The loop was cancelled manually.",
  paused:
    "Paused is a session status, not a committed loop terminal reason.",
};

/** Render the Agent's blocker as one fact line. A committed blocker is
 *  already normalized to ≤500 chars; collapse newlines so the block keeps
 *  its one-fact-per-line shape. */
function blockerText(blocker: string | null): string {
  const text = blocker?.replace(/\s+/g, " ").trim() ?? "";
  return text.length > 0 ? text : "none";
}

/** Render the three fact blocks. The caller owns any heading above them.
 *  `density` selects the shared posture renderer's compact form for terminal
 *  responses; it never changes the facts. */
export function renderResultFacts(
  facts: ResultFacts,
  density: "explain" | "terminal",
): string[] {
  const lines: string[] = ["Agent report"];
  if (!facts.agent) {
    const rollback = facts.loopforge.action === "recovery";
    lines.push(`  none (${rollback ? "rollback directive" : "no evaluation"})`);
  } else {
    lines.push(`  decision: ${facts.agent.decision ?? "not available"}`);
    lines.push(`  blocker: ${blockerText(facts.agent.blocker)}`);
  }

  lines.push("", "LoopForge decision");
  lines.push(`  action: ${facts.loopforge.action}`);
  if (facts.loopforge.loopStopReason === null) {
    lines.push("  loop_stop_reason: none");
  } else {
    lines.push(`  loop_stop_reason: ${facts.loopforge.loopStopReason}`);
    lines.push(
      `    ${LOOP_STOP_REASON_FACTS[facts.loopforge.loopStopReason]}`,
    );
  }
  lines.push(
    `  enforcement_reason: ${facts.loopforge.enforcementReason ?? "none"}`,
  );

  lines.push(
    "",
    facts.machine.committed
      ? "Machine evidence"
      : "Machine evidence (transient; not committed)",
  );
  if (!facts.machine.posture) {
    // Never render a null posture as `machine_backed_success: false`: absence
    // of a committed posture is not a machine denial.
    lines.push("  not available in this projection");
  } else {
    // The ONE posture renderer supplies the content; this formatter only
    // aligns it under the block heading.
    lines.push(...formatEvidencePostureLines(facts.machine.posture, {
      compact: density === "terminal",
    }).map((line) => `  ${line}`));
  }
  return lines;
}
