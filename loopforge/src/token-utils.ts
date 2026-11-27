/** Shared token helpers — content-addressed ids, text normalization,
 *  normalization, and vault entry accessors.
 *
 *  v3.8.1: `tokenize`, `isCjkCodePoint` and `jaccardSimilarity` are gone.
 *  They existed to grade how alike two strings were, and every caller used
 *  that grade as a relationship (same criterion, same constraint, same
 *  sub-goal, task drift). Relationships now come from stable ids, explicit
 *  refs, normalized-exact text, or content hashes — never from a score.
 */

import { createHash } from "node:crypto";

// ── Dedup helper ───────────────────────────────────────────────────────────

/** Filter null/undefined/empty strings, trim, and deduplicate via Set. */
export function unique(values: Array<string | null | undefined>): string[] {
  return [...new Set(values
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter(Boolean))];
}

/** v3.9.4: deduplicate by the SAME normalized-exact identity the stable ID
 *  derivation uses. `unique` is trim-only, so "Tests pass" and "tests pass"
 *  survived as two entries with one `cr-*` id. The first spelling wins. */
export function uniqueNormalized(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const text = value.trim();
    if (!text) continue;
    const key = normalizeText(text);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

// ── Type guard ──────────────────────────────────────────────────────────────

/** Narrow `unknown` to a non-array object. Used across storage, MCP, and
 *  transaction modules to validate JSON-deserialized data before field access. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// ── Vault entry helpers ────────────────────────────────────────────────────

/** Extract the round number from a vault entry-like object by reading
 *  `loop_lineage.round` (v3.7: the legacy `lineage` alias was removed).
 *  Returns 0 if the entry has no recognizable round field. */
export function entryRound(entry: unknown): number {
  const record = isRecord(entry) ? entry : {};
  const lin = (record.loop_lineage ?? {}) as Record<string, unknown>;
  const rnd = lin.round;
  return typeof rnd === "number" && Number.isInteger(rnd) ? rnd : 0;
}

// ── Stable ID derivation (v2.14: single source of truth) ───────────────────

/** Stable 8-hex item ID derived from normalized text — used for
 *  c-/cr-/sg-XXXXXXXX constraint, criterion, and sub-goal IDs.
 *  Previously copy-pasted in prompt-assembler, canonical-state, and
 *  loop-compiler; consolidation must not change the hash strategy
 *  (deterministic across rounds). */
export function deriveItemId(text: string): string {
  return createHash("sha256")
    .update(text.trim().replace(/\s+/g, " ").toLowerCase())
    .digest("hex")
    .slice(0, 8);
}

/** Stable-ID shape shared by constraint/criterion/sub-goal references.
 *  v4.1.1 removed the contract namespaces (rc-/rci-) with the Round
 *  Contract. */
export const STABLE_ID_RE = /^(c|cr|sg)-[a-f0-9]{8}$/;

/** v2.11: Derive a stable criterion ID from its text hash (cr-XXXXXXXX).
 *  Same hash strategy as SubGoal — deterministic across rounds.
 *
 *  v3.8.1: lives here (with the other id helpers) because the criterion fact
 *  derivation and the compiler both need it; it used to sit in loop-compiler,
 *  which would have made `round-facts.ts` ⇄ `loop-compiler.ts` an import
 *  cycle. `loop-compiler.ts` re-exports it, so its public surface is
 *  unchanged. */
export function deriveCriterionId(text: string): string {
  return "cr-" + deriveItemId(text);
}

/** v2.11/v3.9.7: Derive a stable constraint ID from its text hash
 *  (c-XXXXXXXX). Moved here so the constraint lifecycle resolver can use the
 *  one identity helper without importing the compiler. */
export function deriveConstraintId(text: string): string {
  return "c-" + deriveItemId(text);
}

/** The cr-XXXXXXXX shape — the ONE predicate every criterion-reference reader
 *  uses. */
export function isCriterionId(ref: string): boolean {
  return /^cr-[a-f0-9]{8}$/.test(ref);
}

/** v3.9.2: ONE criterion identity rule for the compiler, the prompt and the
 *  submission boundary. A reference matches a criterion when it is the real
 *  cr- id or the exact normalized criterion text. Never similarity. */
export function criterionRefMatches(
  ref: string,
  criterion: string | { id?: string; text: string },
): boolean {
  const text = typeof criterion === "string" ? criterion : criterion.text;
  const id = typeof criterion === "string"
    ? deriveCriterionId(text)
    : (criterion.id ?? deriveCriterionId(criterion.text));

  if (isCriterionId(ref)) {
    return isCriterionId(text) ? ref === text : ref === id;
  }
  if (isCriterionId(text)) return deriveCriterionId(ref) === text;
  return normalizeText(ref) === normalizeText(text);
}

/** v3.9.4: the stable identity of one machine finding for prompt coverage.
 *  It is a DERIVED audit key — never persisted as a second finding source and
 *  never read by compile/decision code. `(check, field, ref)` is the same
 *  subject vocabulary `RecurringFlag` groups on; JSON encoding keeps it
 *  unambiguous and deterministic. */
export function findingKey(flag: {
  check: string;
  field: string;
  ref?: string;
}): string {
  return JSON.stringify([flag.check, flag.field, flag.ref ?? ""]);
}

/** v3.9.7: the stable, user-referenceable id of one current machine finding.
 *  The JSON `findingKey` remains the internal grouping key; `f-` is the id the
 *  prompt renders for the Agent. */
export function deriveFindingId(flag: {
  check: string;
  field: string;
  ref?: string;
}): string {
  return "f-" + deriveItemId(findingKey(flag));
}

// ── Text normalization ─────────────────────────────────────────────────────

/** Normalize text for exact identity comparisons (trim, collapse internal
 *  whitespace, lowercase). No similarity matching. */
export function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

// ── File-path token extraction ──────────────────────────────────────────────

/** File-path-like token pattern (e.g. "src/auth/login.ts"). Previously
 *  duplicated as literals in verification-gate.ts and enforcement-gate.ts;
 *  consolidation must not change the pattern (deterministic matching). */
const FILE_PATH_TOKEN_RE = /[\w./-]+\.[a-z]{2,6}\b/gi;

/** Extract the distinct file-path-like tokens from text. The module-local
 *  /g regex is safe to share across callers: matchAll always consumes the
 *  string to exhaustion, which resets lastIndex before any later use. */
export function extractFilePathTokens(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(FILE_PATH_TOKEN_RE)) found.add(match[0]);
  return [...found];
}
