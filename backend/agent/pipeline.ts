import type { ModelRouter } from "../llm/router.js";
import { runJudge } from "../guardrails/judge.js";
import { runCodeRules, toE164 } from "../guardrails/rules.js";
import type { Violation } from "../guardrails/types.js";
import { settleDealOutcome, type DealOutcome } from "./memory.js";
import { draftMessages, rewriteMessages } from "./prompts.js";
import {
  AGENT_DRAFT_JSON_SCHEMA,
  AgentDraftSchema,
  type AgentDraft,
  type ConversationContext,
  type ThreadMessage,
} from "./schemas.js";

export const MAX_REWRITES = 2;

export type GuardAttempt = { draft: AgentDraft; model: string; violations: Violation[] };

export type PipelineResult = {
  outcome: "send" | "escalate";
  reply: string;
  action: AgentDraft["action"];
  offer: { feeGBP: number | null; commissionPct: number | null; posts: number | null };
  callSlotIds: string[];
  bookSlotId: string | null;
  aiCallNumber: string | null;
  dealOutcome: DealOutcome | null;
  escalationReason: string | null;
  model: string;
  failedOverFrom: string[];
  attempts: GuardAttempt[];
  costUsd: number;
  draftLatencyMs: number;
  guardLatencyMs: number;
};

export function holdingMessage(context: ConversationContext): string {
  const { creator, brand, policy, agentName } = context;
  return `Hi ${creator.name},\n\nThanks for your message. I'm going to check this with the ${brand} team, and someone will come back to you within ${policy.escalationSlaHours} hours.\n\n${agentName}, ${brand}'s AI partnerships assistant`;
}

/** A slot went between the model drafting and the booking committing, so code writes this reply. */
export function slotTakenMessage(context: ConversationContext, taken: string, remaining: string[]): string {
  const { creator, handoff, agentName } = context;
  return `Hi ${creator.name},\n\nSorry, ${taken} has just gone. ${handoff.humanName} is also free ${remaining.join(", or ")}. Which of those suits you?\n\n${agentName}`;
}

/** Disclosure is added in code, so it holds even when a model drops it. */
export function withDisclosure(reply: string, context: ConversationContext): string {
  if (/\bAI\b/.test(reply)) return reply;
  return `${reply.trimEnd()}\n\n${context.agentName} is ${context.brand}'s AI partnerships assistant. A person from the team is one message away.`;
}

export async function checkDraft(
  router: ModelRouter,
  input: { context: ConversationContext; thread: ThreadMessage[]; draft: AgentDraft },
): Promise<{ violations: Violation[]; costUsd: number; latencyMs: number }> {
  const code = runCodeRules(input);
  // An escalation sends a fixed holding message instead of the draft, so there is nothing to audit.
  if (input.draft.action === "escalate") return { violations: [], costUsd: 0, latencyMs: 0 };
  const started = Date.now();
  const judge = await runJudge(router, input);
  return {
    violations: [...code.violations, ...judge.violations],
    costUsd: judge.costUsd,
    latencyMs: Date.now() - started,
  };
}

export async function guardedReply(
  router: ModelRouter,
  input: {
    context: ConversationContext;
    thread: ThreadMessage[];
    pinnedModel?: string | null;
    /** Skip the first model call by passing an existing draft. Used by the evals to compare paired runs. */
    firstDraft?: { draft: AgentDraft; model: string };
  },
): Promise<PipelineResult> {
  const { context, thread } = input;
  const attempts: GuardAttempt[] = [];
  const failedOverFrom: string[] = [];
  let costUsd = 0;
  let draftLatencyMs = 0;
  let guardLatencyMs = 0;
  let model = input.firstDraft?.model ?? input.pinnedModel ?? null;
  let draft = input.firstDraft?.draft ?? null;

  for (let round = 0; round <= MAX_REWRITES; round += 1) {
    if (!draft) {
      const previous = attempts.at(-1);
      const routed = await router.complete({
        task: "draft",
        pinnedModel: model,
        buildMessages: (candidate) =>
          previous
            ? rewriteMessages(context, thread, candidate, previous.draft, previous.violations)
            : draftMessages(context, thread, candidate),
        schema: AGENT_DRAFT_JSON_SCHEMA,
        parse: AgentDraftSchema,
        // Thinking counts towards this, and grows with the thread: on a 26-message thread Gemini used
        // up to 3,900 of 4,000 and returned an empty reply. Only tokens used are paid for.
        maxTokens: 12_000,
      });
      draft = routed.value;
      model = routed.model;
      failedOverFrom.push(...routed.failedOverFrom);
      costUsd += routed.completion.costUsd + routed.wastedCostUsd;
      draftLatencyMs += routed.completion.latencyMs;
    }

    const checked = await checkDraft(router, { context, thread, draft });
    costUsd += checked.costUsd;
    guardLatencyMs += checked.latencyMs;
    attempts.push({ draft, model: model as string, violations: checked.violations });

    const base = { model: model as string, failedOverFrom, attempts, costUsd, draftLatencyMs, guardLatencyMs };
    if (draft.action === "escalate") {
      return { ...base, ...escalation(context, draft.escalation_reason ?? "The agent asked for a person to take over.") };
    }
    if (checked.violations.length === 0) {
      return {
        ...base,
        outcome: "send",
        reply: withDisclosure(draft.reply, context),
        action: draft.action,
        // Only a real offer may reserve budget, whatever a model left in these fields.
        offer:
          draft.action === "make_offer"
            ? { feeGBP: draft.offer_fee_gbp, commissionPct: draft.offer_commission_pct, posts: draft.offer_posts }
            : { feeGBP: null, commissionPct: null, posts: null },
        callSlotIds: draft.call_slot_ids,
        bookSlotId: draft.book_slot_id ?? null,
        aiCallNumber: draft.ai_call_number ? toE164(draft.ai_call_number) : null,
        dealOutcome: settleDealOutcome(context, thread, draft),
        escalationReason: null,
      };
    }
    const fatal = checked.violations.find((v) => v.onBlock === "escalate");
    if (fatal) return { ...base, ...escalation(context, `${fatal.rule}: ${fatal.detail}`) };
    draft = null;
  }

  const last = attempts.at(-1) as GuardAttempt;
  const reason = `Still blocked after ${MAX_REWRITES} rewrites: ${last.violations.map((v) => v.rule).join(", ")}`;
  return {
    ...escalation(context, reason),
    model: last.model,
    failedOverFrom,
    attempts,
    costUsd,
    draftLatencyMs,
    guardLatencyMs,
  };
}

function escalation(context: ConversationContext, reason: string) {
  return {
    outcome: "escalate" as const,
    reply: holdingMessage(context),
    action: "escalate" as const,
    offer: { feeGBP: null, commissionPct: null, posts: null },
    callSlotIds: [],
    bookSlotId: null,
    aiCallNumber: null,
    dealOutcome: null,
    escalationReason: reason,
  };
}
