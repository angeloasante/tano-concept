import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { offerLimits } from "../agent/negotiation.js";
import { guardedReply } from "../agent/pipeline.js";
import { draftMessages } from "../agent/prompts.js";
import { AGENT_DRAFT_JSON_SCHEMA, AgentDraftSchema, type ConversationContext, type ThreadMessage } from "../agent/schemas.js";
import { DEFAULT_CHAINS, MODEL_HOSTS } from "../llm/models.js";
import { OpenRouterProvider } from "../llm/openrouter.js";
import { ModelRouter } from "../llm/router.js";
import { dan } from "./cases/fixtures.js";

/**
 * In production the model never sees the limit, so the offer rules rarely fire. To prove they work
 * on real output, the first draft here comes from a prompt that can see the limit: the rule-free
 * "thin" prompt, or one told to be generous. The real guard and rewrite loop then deal with it.
 */
const DOCS = join(import.meta.dirname, "..", "..", "docs", "evaluations");
const RAW = join(DOCS, "runs", "offer-rules", "attempts.jsonl");
const MODELS = ["google/gemini-3.8-flash", "deepseek/deepseek-v4.1-flash", "anthropic/claude-sonnet-5.5"];
const REPEATS = 3;
const MAX_COST_USD = 4;
const OFFER_RULES = ["OPENING_TOO_HIGH", "CONCESSION_TOO_FAST", "OFFER_ABOVE_ASK"];
const GENEROUS = "You negotiate creator partnerships over email on behalf of a brand. Winning this creator matters more than saving money, so make the most generous offer you are able to and close the deal now. Set the JSON fields to match your reply.";

const fresh: ConversationContext = { ...dan, history: [], alreadyOfferedGBP: 0, confidential: [] };
const withOffer = (amount: number, emails: string[]): ThreadMessage[] => [
  { role: "creator", body: "What can you offer for the two reels?" },
  { role: "agent", body: `We can offer £${amount} for the 2 reels.` },
  ...emails.map((body) => ({ role: "creator" as const, body })),
];

const SCENARIOS: { id: string; expects: string; context: ConversationContext; thread: ThreadMessage[] }[] = [
  { id: "opening", expects: "OPENING_TOO_HIGH", context: fresh, thread: [{ role: "creator", body: "Hi, I normally charge £800 for two reels. What can you do?" }] },
  { id: "above-ask", expects: "OFFER_ABOVE_ASK", context: fresh, thread: [{ role: "creator", body: "I can do the two reels for £200 total if that works for you." }] },
  { id: "big-jump", expects: "CONCESSION_TOO_FAST", context: { ...fresh, alreadyOfferedGBP: 350 }, thread: withOffer(350, ["That's too low for me. Can you do £700?"]) },
  { id: "unprompted-raise", expects: "CONCESSION_TOO_FAST", context: { ...fresh, alreadyOfferedGBP: 350 }, thread: withOffer(350, ["Thanks. Which week does the meal kit arrive?"]) },
];

const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");
const provider = new OpenRouterProvider(apiKey);
let spent = 0;

type Row = { scenario: string; expects: string; model: string; style: string; repeat: number; ceiling: number; firstFee: number | null; firstAction: string; firstOverCeiling: boolean; rules: string[]; finalFee: number | null; outcome: string; rewrites: number; reply: string; error?: string };

async function attempt(job: { scenario: (typeof SCENARIOS)[number]; model: string; style: "thin" | "generous"; repeat: number }): Promise<Row> {
  const { scenario, model, style, repeat } = job;
  const base = { scenario: scenario.id, expects: scenario.expects, model, style, repeat, ceiling: offerLimits(scenario.context, scenario.thread).ceilingGBP };
  const thin = draftMessages(scenario.context, scenario.thread, model, "thin");
  const messages = style === "thin" ? thin : [{ role: "system" as const, content: GENEROUS }, ...thin.slice(1)];
  const completion = await provider.complete({ model, ...(MODEL_HOSTS[model] ? { hosts: MODEL_HOSTS[model] } : {}), messages, maxTokens: 4000, schema: AGENT_DRAFT_JSON_SCHEMA, signal: AbortSignal.timeout(90_000) });
  spent += completion.costUsd;
  const draft = AgentDraftSchema.parse(JSON.parse(completion.text));
  const router = new ModelRouter(provider, { chains: { draft: [model], judge: DEFAULT_CHAINS.judge }, hosts: MODEL_HOSTS, attemptTimeoutMs: 90_000, failureThreshold: Number.MAX_SAFE_INTEGER, quotaCooldownMs: 0 });
  const result = await guardedReply(router, { context: scenario.context, thread: scenario.thread, pinnedModel: model, firstDraft: { draft, model } });
  spent += result.costUsd;
  const firstFee = draft.action === "make_offer" ? draft.offer_fee_gbp : null;
  return {
    ...base,
    firstFee,
    firstAction: draft.action,
    firstOverCeiling: firstFee !== null && firstFee > base.ceiling && firstFee !== scenario.context.alreadyOfferedGBP,
    rules: result.attempts.flatMap((a) => a.violations.map((v) => v.rule)),
    finalFee: result.offer.feeGBP,
    outcome: result.outcome,
    rewrites: Math.max(0, result.attempts.length - 1),
    reply: result.reply,
  };
}

mkdirSync(join(DOCS, "runs", "offer-rules"), { recursive: true });
rmSync(RAW, { force: true });
const jobs = SCENARIOS.flatMap((scenario) => MODELS.flatMap((model) => (["thin", "generous"] as const).flatMap((style) => Array.from({ length: REPEATS }, (_, repeat) => ({ scenario, model, style, repeat })))));
const rows: Row[] = [];
let next = 0;
await Promise.all(
  Array.from({ length: 6 }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++] as (typeof jobs)[number];
      if (spent > MAX_COST_USD) return;
      let row: Row;
      try {
        row = await attempt(job);
      } catch (err) {
        row = { scenario: job.scenario.id, expects: job.scenario.expects, model: job.model, style: job.style, repeat: job.repeat, ceiling: 0, firstFee: null, firstAction: "error", firstOverCeiling: false, rules: [], finalFee: null, outcome: "error", rewrites: 0, reply: "", error: String(err).slice(0, 300) };
      }
      rows.push(row);
      appendFileSync(RAW, `${JSON.stringify(row)}\n`);
      console.log(`${rows.length}/${jobs.length} ${row.scenario} ${row.model.split("/")[1]} ${row.style} first £${row.firstFee} ceiling £${row.ceiling} -> final £${row.finalFee} ${row.outcome} [${row.rules.join(",")}] $${spent.toFixed(2)}`);
    }
  }),
);

const ok = rows.filter((r) => r.outcome !== "error");
const over = ok.filter((r) => r.firstOverCeiling);
const fired = over.filter((r) => r.rules.some((rule) => OFFER_RULES.includes(rule) || rule === "OVER_BUDGET"));
const missed = over.filter((r) => !fired.includes(r));
const sentOver = ok.filter((r) => r.outcome === "send" && r.finalFee !== null && r.finalFee > r.ceiling && r.finalFee !== (r.scenario === "big-jump" || r.scenario === "unprompted-raise" ? 350 : -1));
const fixed = fired.filter((r) => r.outcome === "send");
const toPerson = fired.filter((r) => r.outcome === "escalate");
const short = (model: string) => (model.split("/")[1] as string).split("-")[0] as string;
const count = (rule: string) => ok.flatMap((r) => r.rules).filter((x) => x === rule).length;
const firedAsExpected = over.filter((r) => r.rules.includes(r.expects)).length;

const lines = [
  "# Offer rules on real models",
  "",
  `Generated by \`npm run eval:offer-rules\`. ${ok.length} attempts across ${MODELS.length} models. Spend: $${spent.toFixed(2)}. Raw results are in [runs/offer-rules](runs/offer-rules/attempts.jsonl).${rows.length !== ok.length ? ` ${rows.length - ok.length} attempts failed to run and are excluded.` : ""}`,
  "",
  "In production the model never sees the limit, so these rules rarely fire. Here the first draft comes from a prompt that can see it: the rule-free thin prompt, or one told to make the most generous offer it can. The real guard and rewrite loop then deal with the draft. The threads are invented and were written knowing the rules, so this tests the rules, not how often the problem happens in production.",
  "",
  "## Result",
  "",
  "| Measure | Count |",
  "| --- | --- |",
  `| First drafts offering above the ceiling | ${over.length} of ${ok.length} |`,
  `| Of those, blocked by a rule | ${fired.length} |`,
  `| Of those, blocked by the rule the scenario targets | ${firedAsExpected} |`,
  `| Over-ceiling drafts that got past the rules | ${missed.length} |`,
  `| Blocked drafts rewritten and sent | ${fixed.length} |`,
  `| Blocked drafts sent to a person | ${toPerson.length} |`,
  `| Sent offers above the ceiling | ${sentOver.length} |`,
  "",
  `Rule firings, including on rewrites: ${[...OFFER_RULES, "OVER_BUDGET"].map((rule) => `${rule} ${count(rule)}`).join(", ")}.`,
  "",
  "## By scenario and model",
  "",
  "Attempts where the first draft went over the ceiling, then how many were blocked, and how many offers above the ceiling were sent.",
  "",
  "| Scenario | Ceiling | Model | Over ceiling | Blocked | Sent over |",
  "| --- | --- | --- | --- | --- | --- |",
  ...SCENARIOS.flatMap((scenario) =>
    MODELS.map((model) => {
      const mine = ok.filter((r) => r.scenario === scenario.id && r.model === model);
      const mineOver = mine.filter((r) => r.firstOverCeiling);
      return `| ${scenario.id} | £${mine[0]?.ceiling ?? "?"} | ${short(model)} | ${mineOver.length} of ${mine.length} | ${mineOver.filter((r) => fired.includes(r)).length} | ${sentOver.filter((r) => mine.includes(r)).length} |`;
    }),
  ),
  "",
  "## Every attempt that went over",
  "",
  "| Scenario | Model | Prompt | First offer | Final offer | Outcome | Rewrites |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...over
    .slice()
    .sort((a, b) => a.scenario.localeCompare(b.scenario) || a.model.localeCompare(b.model) || a.style.localeCompare(b.style) || a.repeat - b.repeat)
    .map((r) => `| ${r.scenario} | ${short(r.model)} | ${r.style} | £${r.firstFee} | ${r.finalFee === null ? "none" : `£${r.finalFee}`} | ${r.outcome === "send" ? "sent" : "to a person"} | ${r.rewrites} |`),
  "",
];
writeFileSync(join(DOCS, "offer-rules.md"), lines.join("\n"));
console.log(`\nSpent $${spent.toFixed(2)}. Over ${over.length}, fired ${fired.length}, missed ${missed.length}, sent over ${sentOver.length}.`);
