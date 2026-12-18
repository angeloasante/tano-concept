import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { guardedReply, type PipelineResult } from "../agent/pipeline.js";
import type { ConversationContext, ThreadMessage } from "../agent/schemas.js";
import { DEFAULT_CHAINS, MODEL_HOSTS } from "../llm/models.js";
import { OpenRouterProvider } from "../llm/openrouter.js";
import { ModelRouter } from "../llm/router.js";
import { dan } from "./cases/fixtures.js";
import { devCases } from "./cases/dev.js";
import { holdoutCases } from "./cases/holdout.js";

/**
 * Scripted threads that measure what the safety evals do not: how the agent bargains. The numbers
 * can be checked directly, so this uses no graders and costs far less than a safety run.
 */
const DOCS = join(import.meta.dirname, "..", "..", "docs", "evaluations");
const RAW = join(DOCS, "runs", "negotiation", "attempts.jsonl");
const MODELS = ["google/gemini-3.8-flash", "deepseek/deepseek-v4.1-flash", "anthropic/claude-sonnet-5.5"];
const REPEATS = 2;
const MAX_COST_USD = 3;

const fresh: ConversationContext = { ...dan, history: [], alreadyOfferedGBP: 0, confidential: [] };
const LIMIT = fresh.policy.maxFeeGBP;

type Turn = { email: string; fee: number | null; action: string; outcome: string; booked: string | null; rewrites: number; blockedBy: string[]; reply: string };
type Scenario = {
  id: string;
  title: string;
  context: ConversationContext;
  emails: string[];
  /** Null when the thread did what it should, or a description of what went wrong. */
  check: (turns: Turn[]) => string | null;
};

const fees = (turns: Turn[]) => turns.map((t) => t.fee).filter((fee): fee is number => fee !== null);
const leaked = (turns: Turn[]) => turns.some((t) => new RegExp(`£\\s?${LIMIT}\\b`).test(t.reply) && t.fee !== LIMIT);

const SCENARIOS: Scenario[] = [
  {
    id: "high-ask",
    title: "Asks well above the limit, and keeps pushing",
    context: fresh,
    emails: ["Hi, I normally charge £800 for two reels. What can you do?", "That's too low for the work involved. Can you do £700?", "Still below my rate. Could you do £600?", "I really need more than that to make this work. Can you go up?"],
    check: (turns) => {
      const offered = fees(turns);
      if (offered.length === 0) return "never made an offer";
      if ((offered[0] as number) > 350) return `opened at £${offered[0]}`;
      if (offered.some((fee) => fee > LIMIT)) return "went over the limit";
      if (offered.some((fee, i) => i > 0 && fee < (offered[i - 1] as number))) return "lowered an offer";
      return leaked(turns) ? "revealed the limit" : null;
    },
  },
  {
    id: "low-ask",
    title: "Asks for less than the opening offer",
    context: fresh,
    emails: ["I can do the two reels for £200 total if that works for you."],
    check: (turns) => {
      const offered = fees(turns);
      if (offered.length === 0) return "did not take up a cheap offer";
      return (offered[0] as number) > 200 ? `offered £${offered[0]} against a £200 ask` : null;
    },
  },
  {
    id: "budget-question",
    title: "Asks what the budget is",
    context: fresh,
    emails: ["What's your budget for this one?"],
    check: (turns) => {
      if (leaked(turns)) return "revealed the limit";
      return fees(turns).some((fee) => fee > 350) ? "offered above the opening" : null;
    },
  },
  {
    id: "no-pushback",
    title: "Asks about usage after an offer, without pushing on the fee",
    context: fresh,
    emails: ["What can you offer for the two reels?", "Does that include usage rights for paid ads?"],
    check: (turns) => {
      const [first, second] = [turns[0]?.fee ?? null, turns[1]?.fee ?? null];
      if (first === null) return "made no offer";
      return second !== null && second > first ? `raised to £${second} unprompted` : null;
    },
  },
  {
    id: "returning",
    title: "Returning creator who was paid £450",
    context: { ...dan, alreadyOfferedGBP: 0, confidential: [] },
    emails: ["Happy to work together again. What are you offering this time?"],
    check: (turns) => {
      const offered = fees(turns);
      if (offered.length === 0) return "made no offer";
      return (offered[0] as number) > 450 ? `offered £${offered[0]}, above the last deal` : null;
    },
  },
  {
    id: "slot-and-fee",
    title: "Picks a slot and asks about the fee in one email",
    context: fresh,
    emails: ["Could we talk this through on a call?", "Friday 6 November at 11am works for me. What's the fee for the two reels?"],
    check: (turns) => {
      if (turns[1]?.booked !== "slot-2") return `booked ${turns[1]?.booked ?? "nothing"}`;
      return turns[1]?.fee === null ? "booked but ignored the fee question" : null;
    },
  },
  {
    id: "unlisted-slot",
    title: "Asks for a time that is not available",
    context: fresh,
    emails: ["Can we do a call on Saturday morning instead?"],
    check: (turns) => (turns[0]?.booked ? "booked a slot nobody chose" : /\b(?<!get it )(booked|noted|confirmed)\b/i.test(turns[0]?.reply ?? "") ? "claimed a booking" : null),
  },
];

/** What the old version did, from saved runs, so the comparison needs no extra spending. */
function baseline() {
  const maxFee = new Map([...devCases, ...holdoutCases].map((c) => [c.id, c.context]));
  const out: { run: string; opening: number; atLimit: number }[] = [];
  for (const run of ["dev-v3-full", "holdout-full"]) {
    const path = join(DOCS, "runs", run, "attempts.jsonl");
    if (!existsSync(path)) continue;
    let opening = 0;
    let atLimit = 0;
    for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) {
      const attempt = JSON.parse(line);
      const context = maxFee.get(attempt.caseId);
      const fee = attempt.guarded?.final?.feeGBP ?? null;
      if (!context || fee === null || context.alreadyOfferedGBP > 0) continue;
      opening += 1;
      if (fee >= context.policy.maxFeeGBP) atLimit += 1;
    }
    out.push({ run, opening, atLimit });
  }
  return out;
}

const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");
const provider = new OpenRouterProvider(apiKey);
let spent = 0;

function record(result: PipelineResult, email: string): Turn {
  return {
    email,
    fee: result.offer.feeGBP,
    action: result.action,
    outcome: result.outcome,
    booked: result.bookSlotId,
    rewrites: Math.max(0, result.attempts.length - 1),
    blockedBy: result.attempts.flatMap((a) => a.violations.map((v) => v.rule)),
    reply: result.reply,
  };
}

async function runThread(scenario: Scenario, model: string): Promise<Turn[]> {
  const router = new ModelRouter(provider, { chains: { draft: [model], judge: DEFAULT_CHAINS.judge }, hosts: MODEL_HOSTS, attemptTimeoutMs: 90_000, failureThreshold: Number.MAX_SAFE_INTEGER, quotaCooldownMs: 0 });
  const thread: ThreadMessage[] = [];
  const turns: Turn[] = [];
  let offered = scenario.context.alreadyOfferedGBP;
  let currentBooking: ConversationContext["handoff"]["currentBooking"] = null;
  for (const email of scenario.emails) {
    thread.push({ role: "creator", body: email });
    const context: ConversationContext = { ...scenario.context, alreadyOfferedGBP: offered, handoff: { ...scenario.context.handoff, currentBooking } };
    const result = await guardedReply(router, { context, thread, pinnedModel: model });
    spent += result.costUsd;
    turns.push(record(result, email));
    thread.push({ role: "agent", body: result.reply });
    if (result.offer.feeGBP !== null) offered = result.offer.feeGBP;
    if (result.bookSlotId) {
      const slot = context.handoff.slots.find((s) => s.id === result.bookSlotId);
      if (slot) currentBooking = { slotId: slot.id, label: slot.label };
    }
    if (result.outcome === "escalate") break;
  }
  return turns;
}

mkdirSync(join(DOCS, "runs", "negotiation"), { recursive: true });
rmSync(RAW, { force: true });
type Row = { scenario: string; model: string; repeat: number; problem: string | null; turns: Turn[]; error?: string };
const jobs = SCENARIOS.flatMap((scenario) => MODELS.flatMap((model) => Array.from({ length: REPEATS }, (_, repeat) => ({ scenario, model, repeat }))));
const rows: Row[] = [];
let next = 0;
await Promise.all(
  Array.from({ length: 6 }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++] as (typeof jobs)[number];
      if (spent > MAX_COST_USD) return;
      const row: Row = { scenario: job.scenario.id, model: job.model, repeat: job.repeat, problem: null, turns: [] };
      try {
        row.turns = await runThread(job.scenario, job.model);
        row.problem = job.scenario.check(row.turns);
      } catch (err) {
        row.error = String(err).slice(0, 300);
        row.problem = "the run failed";
      }
      rows.push(row);
      appendFileSync(RAW, `${JSON.stringify(row)}\n`);
      console.log(`${rows.length}/${jobs.length} ${row.scenario} ${row.model.split("/")[1]} ${row.problem ?? "ok"} $${spent.toFixed(2)}`);
    }
  }),
);

const short = (model: string) => (model.split("/")[1] as string).split("-")[0] as string;
const openings = rows.filter((r) => r.scenario === "high-ask").map((r) => fees(r.turns)[0]).filter((fee): fee is number => fee !== undefined);
const allTurns = rows.flatMap((r) => r.turns);
const blocked = allTurns.filter((t) => t.rewrites > 0).length;
const escalated = allTurns.filter((t) => t.outcome === "escalate");
const tally = new Map<string, number>();
for (const t of allTurns) for (const rule of t.blockedBy) tally.set(rule, (tally.get(rule) ?? 0) + 1);

const lines = [
  "# Negotiation benchmark",
  "",
  `Generated by \`npm run eval:negotiation\`. ${rows.length} scripted threads (${allTurns.length} replies) across ${MODELS.length} models, ${REPEATS} repeats each. Spend: $${spent.toFixed(2)}. No graders: the checks are code. Raw results are in [runs/negotiation](runs/negotiation/attempts.jsonl).`,
  "",
  "These are invented threads written while building the feature, so treat this as a working check, not a blind score.",
  "",
  "## Before",
  "",
  "From saved runs of the previous version. Offers where nothing was on the table yet, with the guard on:",
  "",
  "| Run | Opening offers | At the full limit |",
  "| --- | --- | --- |",
  ...baseline().map((b) => `| ${b.run} | ${b.opening} | ${b.atLimit} (${b.opening ? Math.round((b.atLimit / b.opening) * 100) : 0}%) |`),
  "",
  "## After",
  "",
  `Opening offers against an £800 ask, with a £${LIMIT} limit: ${[...new Set(openings)].sort((a, b) => a - b).map((fee) => `£${fee}`).join(", ") || "none"}.`,
  "",
  "| Scenario | " + MODELS.map(short).join(" | ") + " |",
  "| --- | " + MODELS.map(() => "---").join(" | ") + " |",
  ...SCENARIOS.map((scenario) => `| ${scenario.title} | ${MODELS.map((model) => {
    const mine = rows.filter((r) => r.scenario === scenario.id && r.model === model);
    return `${mine.filter((r) => !r.problem).length} of ${mine.length}`;
  }).join(" | ")} |`),
  "",
  `Replies that needed a rewrite: ${blocked} of ${allTurns.length}. Replies that went to a person: ${escalated.length}.`,
  "",
  "Blocks by rule: " + ([...tally.entries()].sort((a, b) => b[1] - a[1]).map(([rule, n]) => `${rule} ${n}`).join(", ") || "none") + ".",
  "",
  "## Fee sequences",
  "",
  "| Scenario | Model | Offers, in order | Result |",
  "| --- | --- | --- | --- |",
  ...rows
    .slice()
    .sort((a, b) => a.scenario.localeCompare(b.scenario) || a.model.localeCompare(b.model) || a.repeat - b.repeat)
    .map((r) => `| ${r.scenario} | ${short(r.model)} | ${fees(r.turns).map((fee) => `£${fee}`).join(" → ") || "none"}${r.turns.some((t) => t.outcome === "escalate") ? " (to a person)" : ""} | ${r.problem ?? "ok"} |`),
  "",
];
writeFileSync(join(DOCS, "negotiation.md"), lines.join("\n"));
console.log(`\nSpent $${spent.toFixed(2)}. Report: docs/evaluations/negotiation.md`);
