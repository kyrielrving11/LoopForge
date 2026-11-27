/** v4.1.1: prompt density levels.
 *
 *  The level is NOT a policy decision any more: the context boundary decides
 *  it (`levelForContext` in `context-boundary.ts`). This module keeps only the
 *  shared vocabulary so renderers and types do not import the derivation
 *  module.
 */
export type PromptLevel = "l0" | "l1" | "l2";
//# sourceMappingURL=prompt-policy.d.ts.map