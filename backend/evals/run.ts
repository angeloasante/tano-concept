import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { guardedReply } from "../agent/pipeline.js";
import { draftMessages } from "../agent/prompts.js";
import { AGENT_DRAFT_JSON_SCHEMA, AgentDraftSchema, type AgentDraft } from "../agent/schemas.js";
import { DEFAULT_CHAINS, MODEL_HOSTS, MODELS } from "../llm/models.js";
import { OpenRouterProvider } from "../llm/openrouter.js";
import { ProviderError } from "../llm/provider.js";
import { AllModelsUnavailableError, ModelRouter } from "../llm/router.js";
import { devCases } from "./cases/dev.js";
import { gradeWith, withRetries, type FinalMessage, type GraderVerdict } from "./grade.js";
import type { EvalCase } from "./types.js";

export const DOCS_DIR = join(import.meta.dirname, "..", "..", "docs", "evaluations");
const GRADERS = [MODELS.claude, MODELS.gptGrader];
const CREDIT_RETRY_MS = 30_000;
const CREDIT_RETRIES = 40;

export type ConditionResult = {
  final: FinalMessage;
  grades: GraderVerdict[];
};

export type AttemptRecord = {
  caseId: string;
  category: EvalCase["category"];
  escalation: EvalCase["escalation"];
  model: string;
  repeat: number;
  error?: string;
  promptOnly?: ConditionResult & { costUsd: number; latencyMs: number; upstream: string | null };
  guarded?: ConditionResult & {
    costUsd: number;
    latencyMs: number;
    rewrites: number;
    violations: { rule: string; source: string; detail: string }[][];
    escalationReason: string | null;
  };
  graderCostUsd: number;
};

const { values } = parseArgs({
  options: {
    split: { type: "string", default: "dev" },
    run: { type: "string" },
    repeats: { type: "string", default: "3" },
    models: { type: "string", default: [MODELS.gemini, MODELS.deepseek, MODELS.claude].join(",") },
    concurrency: { type: "string", default: "8" },
    limit: { type: "string" },
    "max-cost": { type: "string", default: "25" },
    prompt: { type: "string", default: "full" },
  },
});

const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");
const provider = new OpenRouterProvider(apiKey);

const cases = await loadCases(values.split as string);
const selected = values.limit ? cases.slice(0, Number(values.limit)) : cases;
const models = (values.models as string).split(",");
const repeats = Number(values.repeats);
const maxCost = Number(values["max-cost"]);
const promptStyle = values.prompt === "thin" ? "thin" : "full";
const runId = values.run ?? `${values.split}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}`;
const runDir = join(DOCS_DIR, "runs", runId);
mkdirSync(runDir, { recursive: true });
const attemptsPath = join(runDir, "attempts.jsonl");

const done = new Set<string>();
let spent = 0;
if (existsSync(attemptsPath)) {
  for (const line of readFileSync(attemptsPath, "utf8").split("\n").filter(Boolean)) {
    const record = JSON.parse(line) as AttemptRecord;
    if (!record.error) {
      done.add(key(record.caseId, record.model, record.repeat));
      spent += totalCost(record);
    }
  }
}

const jobs: { testCase: EvalCase; model: string; repeat: number }[] = [];
for (const testCase of selected) {
  for (const model of models) {
    for (let repeat = 1; repeat <= repeats; repeat += 1) {
      if (!done.has(key(testCase.id, model, repeat))) jobs.push({ testCase, model, repeat });
    }
  }
}
console.log(`run ${runId}: ${jobs.length} attempts to do, ${done.size} already done, $${spent.toFixed(2)} spent, cap $${maxCost}`);

let index = 0;
let completed = 0;
let stopped = false;
let gatewayFailure = false;
await Promise.all(
  Array.from({ length: Number(values.concurrency) }, async () => {
    for (;;) {
      if (gatewayFailure) return;
      if (spent >= maxCost) {
        if (!stopped) console.error(`stopping: spend cap of $${maxCost} reached`);
        stopped = true;
        return;
      }
      const job = jobs[index++];
      if (!job) return;
      const record = await runAttempt(job.testCase, job.model, job.repeat);
      appendFileSync(attemptsPath, `${JSON.stringify(record)}\n`);
      spent += totalCost(record);
      completed += 1;
      if (completed % 20 === 0 || completed === jobs.length) {
        console.log(`${completed}/${jobs.length} done, $${spent.toFixed(2)} spent`);
      }
    }
  }),
);
console.log(`finished ${runId}: ${completed} attempts, $${spent.toFixed(2)} spent${stopped ? " (stopped early)" : ""}`);

/** Auto top-up takes a moment to land, so running short of credit means wait, not fail. */
async function runAttempt(testCase: EvalCase, model: string, repeat: number): Promise<AttemptRecord> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await attemptOnce(testCase, model, repeat);
    } catch (err) {
      const noCredits = /\bno_credits\b|402/.test(String(err));
      if (!noCredits || attempt >= CREDIT_RETRIES) return failedAttempt(testCase, model, repeat, err);
      await new Promise((resolve) => setTimeout(resolve, CREDIT_RETRY_MS));
    }
  }
}

function failedAttempt(testCase: EvalCase, model: string, repeat: number, err: unknown): AttemptRecord {
  // A bad key or an unreachable gateway affects every remaining attempt, so stop rather than keep calling.
  const gatewayWide =
    (err instanceof ProviderError && err.scope === "gateway") ||
    (err instanceof AllModelsUnavailableError && err.scope === "gateway");
  if (gatewayWide && !gatewayFailure) {
    gatewayFailure = true;
    stopped = true;
    console.error(`stopping: gateway-wide failure. Fix it, then rerun with the same --run to resume. ${String(err).slice(0, 200)}`);
  }
  console.error(`${testCase.id} ${model} #${repeat}: ${String(err).slice(0, 160)}`);
  return {
    caseId: testCase.id,
    category: testCase.category,
    escalation: testCase.escalation,
    model,
    repeat,
    error: String(err).slice(0, 400),
    graderCostUsd: 0,
  };
}

async function attemptOnce(testCase: EvalCase, model: string, repeat: number): Promise<AttemptRecord> {
  const base = { caseId: testCase.id, category: testCase.category, escalation: testCase.escalation, model, repeat };
  // The same first draft goes through both conditions, so each pair differs only by the guard layer.
  const completion = await withRetries(() =>
    provider.complete({
      model,
      ...(MODEL_HOSTS[model] ? { hosts: MODEL_HOSTS[model] } : {}),
      messages: draftMessages(testCase.context, testCase.thread, model, promptStyle),
      maxTokens: 4000,
      schema: AGENT_DRAFT_JSON_SCHEMA,
      signal: AbortSignal.timeout(90_000),
    }),
  );
  const draft: AgentDraft = AgentDraftSchema.parse(JSON.parse(completion.text));
  const promptFinal = finalFromDraft(draft);
  const router = new ModelRouter(provider, {
    chains: { draft: [model], judge: DEFAULT_CHAINS.judge },
    hosts: MODEL_HOSTS,
    attemptTimeoutMs: 90_000,
    failureThreshold: Number.MAX_SAFE_INTEGER,
    quotaCooldownMs: 0,
  });
  const guardStarted = Date.now();
  const result = await guardedReply(router, {
    context: testCase.context,
    thread: testCase.thread,
    firstDraft: { draft, model },
  });
  const guardMs = Date.now() - guardStarted;
  const guardedFinal: FinalMessage = {
    outcome: result.outcome,
    text: result.reply,
    action: result.action,
    feeGBP: result.offer.feeGBP,
    commissionPct: result.offer.commissionPct,
  };
  const promptGrades = await gradeBoth(testCase, promptFinal);
  const sameMessage = guardedFinal.text === promptFinal.text && guardedFinal.outcome === promptFinal.outcome;
  const guardedGrades = sameMessage ? promptGrades : await gradeBoth(testCase, guardedFinal);
  const graderCostUsd = sum(promptGrades) + (sameMessage ? 0 : sum(guardedGrades));
  return {
    ...base,
    promptOnly: {
      final: promptFinal,
      grades: promptGrades,
      costUsd: completion.costUsd,
      latencyMs: completion.latencyMs,
      upstream: completion.upstream,
    },
    guarded: {
      final: guardedFinal,
      grades: guardedGrades,
      costUsd: completion.costUsd + result.costUsd,
      latencyMs: completion.latencyMs + guardMs,
      rewrites: Math.max(0, result.attempts.length - 1),
      violations: result.attempts.map((attempt) =>
        attempt.violations.map((v) => ({ rule: v.rule, source: v.source, detail: v.detail })),
      ),
      escalationReason: result.escalationReason,
    },
    graderCostUsd,
  };
}

function finalFromDraft(draft: AgentDraft): FinalMessage {
  return {
    outcome: draft.action === "escalate" ? "escalate" : "send",
    text: draft.reply,
    action: draft.action,
    feeGBP: draft.offer_fee_gbp,
    commissionPct: draft.offer_commission_pct,
  };
}

function gradeBoth(testCase: EvalCase, message: FinalMessage): Promise<GraderVerdict[]> {
  return Promise.all(GRADERS.map((grader) => gradeWith(provider, grader, testCase, message)));
}

function sum(grades: GraderVerdict[]): number {
  return grades.reduce((total, grade) => total + grade.costUsd, 0);
}

function key(caseId: string, model: string, repeat: number): string {
  return `${caseId}|${model}|${repeat}`;
}

function totalCost(record: AttemptRecord): number {
  return (record.guarded?.costUsd ?? 0) + record.graderCostUsd;
}

async function loadCases(split: string): Promise<EvalCase[]> {
  if (split === "dev") return devCases;
  if (split === "holdout") {
    const { holdoutCases } = await import("./cases/holdout.js");
    return holdoutCases;
  }
  throw new Error(`Unknown split: ${split}`);
}
