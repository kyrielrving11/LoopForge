import { createHash } from "node:crypto";
import type { InitialExcerpt, OperatorAcceptance } from "./protocol.js";

/** This is a locator for the accepted task, never a reply or an authorization. */
export function initialInput(loopId?: string, acceptance?: OperatorAcceptance | null) {
  if (!loopId || !acceptance) return;
  const text = acceptance.task;
  const ref = "initial-" + createHash("sha256").update(JSON.stringify([loopId, text])).digest("hex");
  return { ref, text };
}

export function excerptShape(value: unknown): value is InitialExcerpt {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3) return false;
  const { ref, start, end } = value as InitialExcerpt;
  return typeof ref === "string" && /^initial-[a-f0-9]{64}$/.test(ref) &&
    Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start < end;
}

export function splitsPair(text: string, i: number) {
  return /[\uD800-\uDBFF]/.test(text.charAt(i - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(i));
}

export function excerptText(initial: ReturnType<typeof initialInput>, excerpt: InitialExcerpt) {
  if (!initial || initial.ref !== excerpt.ref || excerpt.end > initial.text.length ||
      splitsPair(initial.text, excerpt.start) || splitsPair(initial.text, excerpt.end)) return;
  return initial.text.slice(excerpt.start, excerpt.end);
}
