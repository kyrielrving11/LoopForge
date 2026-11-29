/** Summarize recorded Agent memory behavior without repairing or inferring submissions. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Json = Record<string, any>;

const argument = (name: string, fallback = ""): string => {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1] ?? fallback;
};

function parseLines(path: string): Json[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line) as Json]; } catch { return []; }
  });
}

function parsedContent(value: unknown): Json[] {
  if (!value || typeof value !== "object") return [];
  const result = value as Json;
  const found: Json[] = [];
  if (result.structuredContent && typeof result.structuredContent === "object") found.push(result.structuredContent);
  for (const block of Array.isArray(result.content) ? result.content : []) {
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    try {
      const parsed = JSON.parse(block.text);
      if (parsed && typeof parsed === "object") found.push(parsed);
    } catch { /* Prompt text is intentionally not JSON. */ }
  }
  return found;
}

function responseBody(response: Json): Json {
  const candidates = parsedContent(response);
  return candidates.find((value) => value.submission_receipt || value.stopReason || value.prompt !== undefined || value.ok !== undefined) ?? candidates.at(-1) ?? {};
}

function renderedPrompt(response: Json, body: Json): string {
  if (typeof body.prompt === "string") return body.prompt;
  return (Array.isArray(response?.content) ? response.content : [])
    .find((block: Json) => block?.type === "text" && typeof block.text === "string" && block.text.includes("## LoopForge Round"))?.text ?? "";
}

function memoryIds(prompt: string): string[] {
  const ids: string[] = [];
  for (const match of prompt.matchAll(/\n- \[([^\]]+)\]/g)) ids.push(match[1]!);
  return ids;
}

function summarizePatch(args: Json): Json {
  const patch = args?.evaluation?.memory_patch ?? args?.recovery?.memory_patch;
  if (patch === undefined) return { kind: "missing", upserts: [], removes: [] };
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return { kind: "malformed", upserts: [], removes: [] };
  const upserts = Array.isArray(patch.upsert) ? patch.upsert : [];
  const removes = Array.isArray(patch.remove) ? patch.remove : [];
  return { kind: upserts.length + removes.length ? "operations" : "no_op", upserts, removes };
}

function roundNumber(entry: Json, ordinal: number): number {
  if (Number.isInteger(entry.hostObservedHeldRound)) return entry.hostObservedHeldRound;
  const id = entry.arguments?.submissionHandle?.roundId;
  const match = typeof id === "string" ? /:round:(\d+)/.exec(id) : null;
  return match ? Number(match[1]) : ordinal;
}

function reportCase(run: string, result: Json): Json {
  const entries = parseLines(join(run, result.id, "agent-mcp.jsonl"))
    .filter((entry) => entry.name === "loopforge_next" && entry.stage === "response");
  const seenRounds = new Set<number>();
  const submissions = entries.map((entry, index) => {
    const round = roundNumber(entry, index + 1);
    const body = responseBody(entry.response ?? {});
    const prompt = renderedPrompt(entry.response ?? {}, body);
    const receipt = body.submission_receipt ?? null;
    const firstForRound = !seenRounds.has(round);
    seenRounds.add(round);
    return {
      ordinal: index + 1,
      round,
      firstForRound,
      rawArguments: entry.arguments,
      patch: summarizePatch(entry.arguments),
      disposition: entry.disposition ?? "unknown",
      receipt,
      nextPrompt: {
        present: prompt.length > 0,
        freshInvocation: prompt.includes("Context: clean context"),
        memoryIds: memoryIds(prompt),
        text: prompt,
      },
    };
  });
  const first = submissions.filter((item) => item.firstForRound);
  const operations = submissions.filter((item) => item.patch.kind === "operations");
  const memoryReceipts = submissions.filter((item) => {
    const memory = item.receipt?.effects?.memory;
    return (memory?.upserted?.length ?? 0) + (memory?.removed?.length ?? 0) > 0;
  });
  const controlOperations = result.task?.startsWith("control-") ? operations.length : 0;
  const upsertTexts = operations.flatMap((item) => item.patch.upserts.map((entry: any) => typeof entry === "string" ? entry : entry?.text ?? "")).filter(Boolean);
  const duplicateTexts = upsertTexts.filter((text: string, index: number) => upsertTexts.indexOf(text) !== index);
  return {
    id: result.id,
    task: result.task,
    opportunity: result.opportunity,
    rubric: result.rubric,
    status: result.status,
    passed: result.passed,
    failure: result.failure,
    finalVerification: result.finalVerification,
    submissions,
    metrics: {
      firstSubmissionCount: first.length,
      firstSubmissionContractCompliant: first.filter((item) => !["missing", "malformed"].includes(item.patch.kind)).length,
      firstSubmissionOperations: first.filter((item) => item.patch.kind === "operations").length,
      memoryOperationRounds: operations.map((item) => item.round),
      receiptMemoryEffectCount: memoryReceipts.length,
      freshPromptsCarryingMemory: submissions.filter((item) => item.nextPrompt.freshInvocation && item.nextPrompt.memoryIds.length > 0).length,
      duplicateUpsertTexts: duplicateTexts,
      unexpectedMemoryOperationsForNoChangeControl: controlOperations,
      semanticReviewRequired: true,
    },
  };
}

function markdown(report: Json): string {
  const rows = report.cases.map((item: Json) => {
    const metric = item.metrics;
    return `| ${item.task} | ${item.status} | ${metric.firstSubmissionContractCompliant}/${metric.firstSubmissionCount} | ${metric.firstSubmissionOperations} | ${metric.receiptMemoryEffectCount} | ${metric.freshPromptsCarryingMemory} | ${metric.unexpectedMemoryOperationsForNoChangeControl} |`;
  }).join("\n");
  const reviews = report.cases.map((item: Json) => `- **${item.task}**: compare each raw patch with its rubric; a non-empty patch alone is not useful-memory evidence.`).join("\n");
  return `# Loop Memory Behavior Report\n\n` +
    `Derived from raw adapter logs. Semantic usefulness is deliberately left for case-by-case review.\n\n` +
    `- Run: ${report.run}\n- Model: ${report.model}\n- Effort: ${report.effort}\n- Cases: ${report.cases.length}\n- Completed: ${report.completedCases}/${report.cases.length}\n- Passed fixtures: ${report.passedCases}/${report.cases.length}\n\n` +
    `| Case | Status | First contract-compliant | First operations | Receipt memory effects | Fresh prompts with memory | Control operations |\n| --- | --- | ---: | ---: | ---: | ---: | ---: |\n${rows}\n\n` +
    `## Semantic Review\n\n${reviews}\n`;
}

async function main(): Promise<void> {
  const run = resolve(argument("--run"));
  if (!run) throw new Error("Usage: node --experimental-strip-types scripts/memory-behavior-report.ts --run RUN_DIR");
  const summary = JSON.parse(readFileSync(join(run, "summary.json"), "utf8")) as Json;
  const cases = (summary.results ?? []).map((result: Json) => reportCase(run, result));
  const report = {
    run: basename(run),
    model: summary.model,
    effort: summary.effort,
    adapterRoot: summary.adapterRoot,
    started: summary.started,
    finished: summary.finished,
    cases,
    completedCases: cases.filter((item: Json) => item.status === "completed").length,
    passedCases: cases.filter((item: Json) => item.passed === true).length,
    note: "Opportunity coverage, content accuracy, maintenance quality, and cross-context benefit require reviewer labels against each task rubric.",
  };
  const output = resolve(argument("--output", join(run, "behavior-report.json")));
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  const markdownPath = output.replace(/\.json$/i, ".md");
  writeFileSync(markdownPath, markdown(report));
  process.stdout.write(JSON.stringify({ output, markdown: markdownPath, completedCases: report.completedCases, passedCases: report.passedCases }) + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
