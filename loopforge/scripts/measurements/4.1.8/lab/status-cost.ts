// Offline lab metadata only. Never copy arbitrary arguments, IDs or content
// into a measurement, even when a call is malformed or refused.
const views = new Set(["session", "handle", "loop", "all", "audit", "explain"]);
export function statusCost(args: { view?: unknown; round?: unknown },
  content: readonly { text?: string }[]) {
  const { view = "session" } = args;
  const round = args.round;
  return {
    view: typeof view === "string" && views.has(view) ? view : "invalid",
    ...(view === "explain" ? {
      round: round === undefined ? "all" :
        typeof round === "number" && Number.isSafeInteger(round) && round > 0 ? round : "invalid",
    } : {}),
    responseBytes: content.reduce((sum, item) => sum + Buffer.byteLength(item.text ?? ""), 0),
  };
}

type Cost = ReturnType<typeof statusCost>;
export function summarizeStatus(calls: readonly { name: string; statusCost?: Cost }[]) {
  const status = calls.filter(c => c.name === "loopforge_status");
  const measured = status.flatMap(c => c.statusCost ? [c.statusCost] : []);
  const grouped = new Map<string, { calls: number; bytes: number }>();
  for (const entry of measured) {
    const key = entry.view === "explain" ? "explain/" + entry.round : entry.view;
    const tally = grouped.get(key) ?? { calls: 0, bytes: 0 };
    tally.calls++;
    tally.bytes += entry.responseBytes;
    grouped.set(key, tally);
  }
  return { unmeasured: status.length - measured.length, measured: Object.fromEntries(grouped) };
}
