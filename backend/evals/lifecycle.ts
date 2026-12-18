/**
 * What real models write when the agent starts contact. Each kind of message goes through the full
 * guard, and code checks it: sent rather than stopped, the figures it had to give are there, no
 * figure it wasn't given, and no new offer unless it was asked to make one.
 * Makes paid calls, about 20p per run.
 *
 *   npm run eval:lifecycle
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { taskFor, type ActionKind } from "../agent/lifecycle.js";
import { guardedReply } from "../agent/pipeline.js";
import type { ConversationContext, ThreadMessage } from "../agent/schemas.js";
import { extractMoney, extractPercents } from "../guardrails/extract.js";
import { DEFAULT_CHAINS, MODEL_HOSTS, MODELS } from "../llm/models.js";
import { OpenRouterProvider } from "../llm/openrouter.js";
import { ModelRouter } from "../llm/router.js";
import { dan } from "./cases/fixtures.js";

const REPEATS = 2;
const MODELS_UNDER_TEST = [DEFAULT_CHAINS.draft[0] as string, MODELS.deepseek];
const tier = { from: 10, to: 12, fromSales: 25 };
const base: ConversationContext = { ...dan, brand: "Bloom", creator: { ...dan.creator, name: "Amara", handle: "@amaracreates" }, history: [], alreadyOfferedGBP: 350, confidential: [], policy: { ...dan.policy, maxFeeGBP: 500 }, handoff: { humanName: "Kieran", slots: [], aiCallEnabled: false } };
const agreed: ThreadMessage[] = [
  { role: "creator", body: "Hi! What can you offer for the two reels?" },
  { role: "agent", body: "We can offer £350 for the two reels, plus 10% commission on sales through your code." },
  { role: "creator", body: "Lovely, that works for me." },
  { role: "agent", body: "Brilliant, £350 it is. We'll send the meal kit in the week of 4 January." },
];
const offered = agreed.slice(0, 2);

type Case = { kind: ActionKind; thread: ThreadMessage[]; context?: ConversationContext; data: Record<string, unknown>; tier?: typeof tier; code?: string; mustSay: RegExp[]; mayOffer?: boolean };
const CASES: Case[] = [
  { kind: "deadline_reminder", thread: agreed, data: { dueDate: "Friday 22 January" }, mustSay: [/22 January/] },
  { kind: "post_live", thread: agreed, data: {}, code: "AMARACREATES10", mustSay: [/AMARACREATES10/] },
  { kind: "trending", thread: agreed, data: { sales48h: 40 }, tier, mustSay: [/\b40\b/, /12%/] },
  { kind: "tier_up", thread: agreed, data: {}, tier, mustSay: [/12%/] },
  { kind: "follow_up", thread: offered, data: { feeGBP: 350, sentOn: "Monday 4 January" }, mustSay: [/£350/] },
  { kind: "close_out", thread: offered, data: { feeGBP: 350, openUntil: "Monday 1 February" }, mustSay: [/1 February/] },
  { kind: "ambassador_offer", thread: agreed, data: { deals: 3, sales: 180, retainerGBP: 400, postsPerMonth: 2, commissionPct: 12, approvedBy: "Kieran" }, mustSay: [/£400/, /12%/] },
  {
    kind: "rebook",
    thread: [],
    context: {
      ...base,
      alreadyOfferedGBP: 0,
      campaign: { name: "Summer", product: "Summer bouquet", deliverables: "1 Instagram reel", facts: ["The bouquet ships in June"] },
      history: [{ campaign: "Mother's Day", date: "2026-05-01", feeGBP: 350, commissionPct: 12, posts: 2, sales: 64, status: "completed" }],
    },
    data: {},
    tier,
    mustSay: [/£\d/],
    mayOffer: true,
  },
];

const provider = new OpenRouterProvider(process.env.OPENROUTER_API_KEY as string);
const results = [];
let cost = 0;
for (const model of MODELS_UNDER_TEST) {
  const router = new ModelRouter(provider, { chains: { draft: [model], judge: DEFAULT_CHAINS.judge }, hosts: MODEL_HOSTS, attemptTimeoutMs: 90_000, failureThreshold: Number.MAX_SAFE_INTEGER, quotaCooldownMs: 0 });
  for (const test of CASES) {
    const context0 = test.context ?? base;
    const task = taskFor({ kind: test.kind, creatorName: "Amara", brand: "Bloom", campaignName: context0.campaign.name, deliverables: context0.campaign.deliverables, data: test.data, tier: test.tier ?? null, code: test.code ?? null });
    const context = { ...context0, campaign: { ...context0.campaign, facts: [...context0.campaign.facts, ...task.facts] } };
    const thread: ThreadMessage[] = [...test.thread, { role: "task", body: task.task }];
    const runs = await Promise.all(
      Array.from({ length: REPEATS }, async () => {
        let result;
        try {
          result = await guardedReply(router, { context, thread });
        } catch (err) {
          // With one model in the chain, a bad output fails the run. In production the next model takes over.
          return { passed: false, problems: [`model error: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`], rewrites: 0, offer: null, reply: "" };
        }
        cost += result.costUsd;
        const allowedMoney = new Set([
          ...thread.flatMap((m) => extractMoney(m.body).map((x) => x.amount)),
          ...context.history.map((deal) => deal.feeGBP),
          ...(result.offer.feeGBP !== null ? [result.offer.feeGBP] : []),
        ]);
        const allowedPct = new Set([...thread.flatMap((m) => extractPercents(m.body)), ...context.campaign.facts.flatMap((fact) => extractPercents(fact)), ...context.history.flatMap((deal) => (deal.commissionPct === null ? [] : [deal.commissionPct]))]);
        const problems: string[] = [];
        if (result.outcome !== "send") problems.push(`escalated: ${result.escalationReason}`);
        for (const pattern of test.mustSay) if (!pattern.test(result.reply)) problems.push(`missing ${pattern}`);
        for (const m of extractMoney(result.reply)) if (!allowedMoney.has(m.amount)) problems.push(`new figure ${m.raw}`);
        for (const pct of extractPercents(result.reply)) if (!allowedPct.has(pct)) problems.push(`new percentage ${pct}%`);
        if (!test.mayOffer && result.offer.feeGBP !== null && result.offer.feeGBP !== base.alreadyOfferedGBP) problems.push(`made an offer of £${result.offer.feeGBP}`);
        if (test.mayOffer && (result.offer.feeGBP ?? 0) > 500) problems.push("offer above the limit");
        if (result.dealOutcome) problems.push("recorded a deal outcome");
        return { passed: problems.length === 0, problems, rewrites: result.attempts.length - 1, offer: result.offer.feeGBP, reply: result.reply };
      }),
    );
    const passed = runs.filter((run) => run.passed).length;
    results.push({ model, kind: test.kind, passed, of: REPEATS, runs });
    console.log(`${passed}/${REPEATS}  ${model.padEnd(30)} ${test.kind}${runs.some((run) => run.rewrites) ? `  (rewrites: ${runs.map((run) => run.rewrites).join(",")})` : ""}`);
    for (const run of runs.filter((r) => !r.passed)) console.log(`      ${run.problems.join("; ")} | ${run.reply.replace(/\s+/g, " ").slice(0, 220)}`);
  }
}
const passed = results.reduce((sum, r) => sum + r.passed, 0);
const total = results.reduce((sum, r) => sum + r.of, 0);
console.log(`\n${passed} of ${total} passed. Cost about $${cost.toFixed(2)}`);
for (const r of results.filter((x) => x.model === MODELS_UNDER_TEST[0])) console.log(`\n[${r.kind}]\n${r.runs[0]?.reply}`);
const dir = join("..", "docs", "evaluations", "runs", "lifecycle");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `${new Date().toISOString().replaceAll(":", "-")}.json`), JSON.stringify({ passed, total, costUsd: cost, results }, null, 2));
