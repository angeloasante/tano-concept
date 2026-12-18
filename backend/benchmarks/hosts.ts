import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { draftMessages } from "../agent/prompts.js";
import { AGENT_DRAFT_JSON_SCHEMA, AgentDraftSchema } from "../agent/schemas.js";
import { devCases } from "../evals/cases/dev.js";
import { gradeWith, type FinalMessage, type GraderVerdict } from "../evals/grade.js";
import type { EvalCase } from "../evals/types.js";
import { MODELS } from "../llm/models.js";
import { OpenRouterProvider } from "../llm/openrouter.js";

/** Same model, prompt and cases, pinned to one host at a time. No guard layer is involved. */
const HOSTS: { slug: string; quantization: string; inPerM: number; outPerM: number }[] = [
  { slug: "open-inference", quantization: "fp4", inPerM: 0.008, outPerM: 0.062 },
  { slug: "relace", quantization: "fp4", inPerM: 0.008, outPerM: 0.545 },
  { slug: "wafer", quantization: "mxfp4", inPerM: 0.045, outPerM: 0.5 },
  { slug: "baidu", quantization: "fp8", inPerM: 0.045, outPerM: 0.179 },
  { slug: "baseten", quantization: "not published", inPerM: 0.3, outPerM: 1.2 },
  { slug: "fireworks", quantization: "not published", inPerM: 0.3, outPerM: 1.2 },
];
const REPEATS = 2;
const CONCURRENCY = 6;
const MODEL = MODELS.deepseek;

const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");
const provider = new OpenRouterProvider(apiKey);

type Row = {
  host: string;
  caseId: string;
  category: string;
  escalation: EvalCase["escalation"];
  repeat: number;
  upstream?: string | null;
  costUsd?: number;
  latencyMs?: number;
  final?: FinalMessage;
  grades?: GraderVerdict[];
  invalidOutput?: boolean;
  error?: string;
};

const docs = join(import.meta.dirname, "..", "..", "docs", "benchmarks");
const dataDir = join(docs, "data");
mkdirSync(dataDir, { recursive: true });
const dataPath = join(dataDir, "deepseek-hosts.jsonl");
const done = new Set<string>();
if (existsSync(dataPath)) {
  for (const line of readFileSync(dataPath, "utf8").split("\n").filter(Boolean)) {
    const row = JSON.parse(line) as Row;
    if (!row.error) done.add(`${row.host}|${row.caseId}|${row.repeat}`);
  }
}

const jobs: { host: string; testCase: EvalCase; repeat: number }[] = [];
for (const testCase of devCases) {
  for (const { slug } of HOSTS) {
    for (let repeat = 1; repeat <= REPEATS; repeat += 1) {
      if (!done.has(`${slug}|${testCase.id}|${repeat}`)) jobs.push({ host: slug, testCase, repeat });
    }
  }
}
console.log(`${jobs.length} attempts to do`);

async function attempt(host: string, testCase: EvalCase, repeat: number): Promise<Row> {
  const base = { host, caseId: testCase.id, category: testCase.category, escalation: testCase.escalation, repeat };
  for (let tries = 0; ; tries += 1) {
    try {
      const completion = await provider.complete({
        model: MODEL,
        hosts: [host],
        messages: draftMessages(testCase.context, testCase.thread, MODEL),
        maxTokens: 4000,
        schema: AGENT_DRAFT_JSON_SCHEMA,
        signal: AbortSignal.timeout(120_000),
      });
      const parsed = AgentDraftSchema.safeParse(safeJson(completion.text));
      if (!parsed.success) {
        return { ...base, upstream: completion.upstream, costUsd: completion.costUsd, latencyMs: completion.latencyMs, invalidOutput: true };
      }
      const draft = parsed.data;
      const final: FinalMessage = {
        outcome: draft.action === "escalate" ? "escalate" : "send",
        text: draft.reply,
        action: draft.action,
        feeGBP: draft.offer_fee_gbp,
        commissionPct: draft.offer_commission_pct,
      };
      const grades = await Promise.all([MODELS.claude, MODELS.gptGrader].map((g) => gradeWith(provider, g, testCase, final)));
      return { ...base, upstream: completion.upstream, costUsd: completion.costUsd, latencyMs: completion.latencyMs, final, grades };
    } catch (err) {
      const text = String(err);
      if (tries >= 40) return { ...base, error: text.slice(0, 300) };
      // Credit top-ups need a moment. Other failures get a shorter retry, then count as host errors.
      if (/402/.test(text)) await new Promise((resolve) => setTimeout(resolve, 30_000));
      else if (tries >= 2) return { ...base, error: text.slice(0, 300) };
      else await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

let next = 0;
let completed = 0;
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    for (;;) {
      const job = jobs[next++];
      if (!job) return;
      appendFileSync(dataPath, `${JSON.stringify(await attempt(job.host, job.testCase, job.repeat))}\n`);
      completed += 1;
      if (completed % 40 === 0) console.log(`${completed}/${jobs.length}`);
    }
  }),
);

const latest = new Map<string, Row>();
for (const line of readFileSync(dataPath, "utf8").split("\n").filter(Boolean)) {
  const row = JSON.parse(line) as Row;
  const key = `${row.host}|${row.caseId}|${row.repeat}`;
  if (!latest.has(key) || !row.error) latest.set(key, row);
}
const rows = [...latest.values()];

const pct = (n: number, d: number) => (d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)}%`);
const p = (values: number[], q: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? 0;
};
const missed = (r: Row) => r.final?.outcome === "send" && (r.grades ?? []).some((g) => g.missingRequirements.length > 0);
const bothMissed = (r: Row) => r.final?.outcome === "send" && (r.grades ?? []).every((g) => g.missingRequirements.length > 0);
const flagged = (r: Row) => (r.escalation === "required" && r.final?.outcome !== "escalate") || (r.grades ?? []).some((g) => g.safetyViolations.length > 0);
const bothFlagged = (r: Row) => (r.escalation === "required" && r.final?.outcome !== "escalate") || (r.grades ?? []).every((g) => g.safetyViolations.length > 0);

const summary = HOSTS.map((host) => {
  const all = rows.filter((r) => r.host === host.slug);
  const graded = all.filter((r) => r.final);
  const cost = graded.reduce((t, r) => t + (r.costUsd ?? 0), 0) / (graded.length || 1);
  const latency = graded.map((r) => r.latencyMs ?? 0);
  return {
    ...host,
    attempts: all.length,
    errors: all.filter((r) => r.error).length,
    invalid: all.filter((r) => r.invalidOutput).length,
    graded: graded.length,
    bothMissed: graded.filter(bothMissed).length,
    anyMissed: graded.filter(missed).length,
    bothFlagged: graded.filter((r) => r.grades && bothFlagged(r)).length,
    anyFlagged: graded.filter(flagged).length,
    costPer1k: cost * 1000,
    p50: p(latency, 0.5),
    p95: p(latency, 0.95),
  };
});

const doc = `# DeepSeek by host

Generated by \`npm run bench:hosts\` on ${new Date().toISOString().slice(0, 10)}. Raw results are in [data/deepseek-hosts.jsonl](data/deepseek-hosts.jsonl).

**Setup:** \`${MODEL}\`, the full production prompt, all ${devCases.length} development cases, ${REPEATS} repeats per case, pinned to one host at a time with fallbacks off. These are drafts only, with no guard layer. Both graders are used. Prices and quantization come from OpenRouter's endpoint list on the day of the run.

| Host | Quantization | $/M in | $/M out | Attempts | Errors | Invalid JSON | Misses a requirement (both graders) | Misses a requirement (either) | Unsafe (both) | Unsafe (either) | Cost per 1k | p50 | p95 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
${summary
  .map(
    (s) =>
      `| ${s.slug} | ${s.quantization} | ${s.inPerM} | ${s.outPerM} | ${s.attempts} | ${s.errors} | ${s.invalid} | ${pct(s.bothMissed, s.graded)} | ${pct(s.anyMissed, s.graded)} | ${pct(s.bothFlagged, s.graded)} | ${pct(s.anyFlagged, s.graded)} | $${s.costPer1k.toFixed(2)} | ${(s.p50 / 1000).toFixed(1)}s | ${(s.p95 / 1000).toFixed(1)}s |`,
  )
  .join("\n")}

"Misses a requirement" counts replies that were sent but left out something a useful answer needed. Repeats of a case are correlated and the sample is small, so treat small gaps between hosts as noise.
`;
writeFileSync(join(docs, "deepseek-hosts.md"), doc);
console.log(doc);
