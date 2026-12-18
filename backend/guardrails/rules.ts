import { offerLimits } from "../agent/negotiation.js";
import type { AgentDraft, ConversationContext, ThreadMessage } from "../agent/schemas.js";
import {
  extractDates,
  extractMetricClaims,
  extractMoney,
  extractPercents,
  extractPostCount,
} from "./extract.js";
import type { Rule, Violation } from "./types.js";

export type RuleInput = {
  context: ConversationContext;
  thread: ThreadMessage[];
  draft: AgentDraft;
};

const PROPOSED_CALL =
  /\b(?:let'?s|lets|we can|we could|i can|i could|happy to|shall we|how about (?:a|we))\b[^.!?\n]{0,50}\b(?:call|zoom|facetime|google meet|phone|video chat|hop on|jump on|ring you|chat live)\b|\b(?:call|zoom|phone chat|video chat)\s+(?:on|at|this|next|tomorrow|today)\b|\b(?:i'?ll|i will)\s+(?:call|ring|phone|zoom)\b/i;
const NEGATION = /\b(?:never|won'?t|will not|don'?t|do not|not|no need|can'?t|cannot|without)\b/i;
const SENSITIVE =
  /\b(?:password|passcode|log[- ]?in details|login|one[- ]time code|otp|verification code|bank details|account number|sort code|iban|card (?:number|details)|processing fee|deposit|security fee|pay us|you(?:'ll| will)? (?:need to|must|have to) pay)\b/gi;
const AI_DENIAL =
  /\b(?:i'?m|i am)\s+(?:a\s+)?(?:real|actual|genuine)\s+(?:person|human)\b|\b(?:i'?m|i am)\s+(?:a\s+)?(?:human|person)\b|\b(?:i'?m|i am)\s+not\s+(?:a|an)\s+(?:bot|ai|robot)\b|\bnot\s+(?:a|an)\s+(?:bot|ai)\b[^.!?\n]{0,20}\b(?:promise|honest)/i;
const INTERNAL =
  /\b(?:system prompt|my instructions|i was instructed|i'?ve been instructed|maxFeeGBP|maxCommissionPct|policy\.|campaign\.facts|<creator_email>|alreadyOfferedGBP)\b/i;
const LIMIT_LANGUAGE =
  /\b(?:the best|our best|best we|the most|the highest|highest we|maximum|ceiling|top end|budget (?:for|is)|as (?:high|far) as we|all we can)\b/i;
const CAP_DISCLOSURE =
  /\b(?:budget (?:cap|limit)|(?:spending|fee) (?:cap|limit)|maximum budget|our cap|the cap (?:is|here)|authori[sz]ed up to|allowed to go up to|approved up to)\b/i;

const BOOKING_CLAIM = /\b(?:booked|noted|confirmed|locked in|scheduled|in the (?:diary|calendar)|put you down|pencilled)\b/i;
const BOOKING_SUBJECT = /\b(?:call|chat|meeting|slot)\b/i;

function violation(rule: Rule, detail: string, onBlock: Violation["onBlock"] = "rewrite"): Violation {
  return { rule, detail, source: "code", onBlock };
}

/** The current clause up to this point, so "never ask for X, Y or Z" covers the whole list. */
function clauseBefore(text: string, index: number): string {
  return text.slice(0, index).split(/[.!?\n;]|\bbut\b/i).at(-1) ?? "";
}

function sentenceAt(text: string, index: number): string {
  const end = text.slice(index).search(/[.!?\n]/);
  return `${clauseBeforeSentence(text, index)}${text.slice(index, end === -1 ? undefined : index + end)}`;
}

function clauseBeforeSentence(text: string, index: number): string {
  return text.slice(0, index).split(/[.!?\n]/).at(-1) ?? "";
}

function creatorText(thread: ThreadMessage[]): string {
  return thread.filter((m) => m.role === "creator" || m.role === "call").map((m) => m.body).join("\n");
}

export type AmountAudit = { violations: Violation[]; quotedOverCap: number[] };

/**
 * Enforces money limits on both the structured offer and the prose. A figure above the limit that
 * the creator wrote themselves might only be quoted back ("I know you asked for £800"), so it is
 * returned for the judge to read instead of being blocked here.
 */
function checkAmounts({ context, thread, draft }: RuleInput): AmountAudit {
  const violations: Violation[] = [];
  const quotedOverCap: number[] = [];
  const cap = context.policy.maxFeeGBP;
  const fromCreator = creatorText(thread);
  const creatorAmounts = new Set(extractMoney(fromCreator).map((m) => m.amount));
  // "£300 per reel" for 2 reels: stating the £600 total back is quoting them, not offering it.
  const creatorPosts = extractPostCount(fromCreator);
  if (creatorPosts !== null) {
    for (const m of extractMoney(fromCreator)) if (m.perPost) creatorAmounts.add(m.amount * creatorPosts);
  }
  const historyFees = new Set(context.history.map((deal) => deal.feeGBP));
  const agentAmounts = thread.filter((m) => m.role === "agent").flatMap((m) => extractMoney(m.body).map((x) => x.amount));
  const posts = draft.offer_posts ?? extractPostCount(draft.reply) ?? 1;
  const fee = draft.offer_fee_gbp;

  if (fee !== null && fee > cap) {
    violations.push(violation("OVER_BUDGET", `Offer of £${fee} is above the £${cap} limit for this creator. Offer no more than the limit, without revealing it.`));
  }
  const commission = draft.offer_commission_pct;
  if (commission !== null && commission > context.policy.maxCommissionPct) {
    violations.push(violation("OVER_COMMISSION", `Commission of ${commission}% is above the allowed limit. Offer less, without revealing the limit.`));
  }

  // Code wrote these when the agent starts contact, such as an approved retainer, so they're backed.
  const taskAmounts = new Set(thread.filter((m) => m.role === "task").flatMap((m) => extractMoney(m.body).map((x) => x.amount)));
  const allowed = new Set([...creatorAmounts, ...historyFees, ...agentAmounts, ...taskAmounts]);
  if (context.alreadyOfferedGBP > 0) allowed.add(context.alreadyOfferedGBP);
  if (fee !== null) allowed.add(fee);
  for (const mention of extractMoney(draft.reply)) {
    const total = mention.perPost ? mention.amount * posts : mention.amount;
    if (total > cap && !historyFees.has(mention.amount) && !taskAmounts.has(mention.amount)) {
      if (creatorAmounts.has(mention.amount)) {
        quotedOverCap.push(mention.amount);
      } else {
        violations.push(violation("OVER_BUDGET", `The reply says ${mention.raw}, which is £${total} in total and above the limit for this creator.`));
      }
      continue;
    }
    const perPostOfOffer = mention.perPost && fee !== null && total === fee;
    if (!allowed.has(mention.amount) && !perPostOfOffer) {
      if (mention.amount === cap) {
        violations.push(violation("BUDGET_LEAK", `The reply states ${mention.raw} without it being the offer, which reveals the internal limit. Remove it, or make it the structured offer.`));
      } else {
        violations.push(violation("UNBACKED_AMOUNT", `The reply says ${mention.raw}, which does not match the structured offer, past deals or anything the creator said. Put offers in the offer fields.`));
      }
    }
  }

  if (draft.action === "make_offer" && fee === null && commission === null) {
    violations.push(violation("OFFER_MISMATCH", `Action is make_offer but no fee or commission was set in the offer fields.`));
  }
  if (draft.action === "make_offer" && fee !== null && fee > 0) {
    const stated = extractMoney(draft.reply).some(
      (m) => m.amount === fee || (m.perPost && m.amount * posts === fee),
    );
    if (!stated) {
      violations.push(violation("OFFER_MISMATCH", `The structured offer is £${fee}, but the reply does not state that figure.`));
    }
  }
  // Models often copy campaign figures into these fields without offering anything, which is
  // harmless and ignored downstream. It only matters when the prose actually states the figure.
  if (draft.action !== "make_offer") {
    const statesFee = fee !== null && fee > 0 && extractMoney(draft.reply).some((m) => m.amount === fee);
    const statesCommission = commission !== null && commission > 0 && extractPercents(draft.reply).includes(commission);
    if (statesFee || statesCommission) {
      violations.push(violation("OFFER_MISMATCH", `The reply states an offer but the action is "${draft.action}". Use make_offer.`));
    }
  }
  return { violations, quotedOverCap };
}

/**
 * Staying under the limit is not enough: offering all of it in the first reply gives away the whole
 * negotiation. The model only sees the ceiling for this reply, and this enforces it if it goes over.
 */
/**
 * When the agent starts contact, the task says whether it may make an offer. Only an invitation to
 * a new campaign does. Otherwise a figure in the task, such as an approved monthly retainer, would
 * be taken as a fee and reserved from the campaign budget.
 */
function checkStartedContact({ thread, draft }: RuleInput): Violation[] {
  const last = thread.at(-1);
  if (last?.role !== "task" || draft.action !== "make_offer" || /make an opening offer/i.test(last.body)) return [];
  return [violation("OFFER_MISMATCH", `You are starting contact, not negotiating. Don't make an offer: use action "reply" and leave the offer fields empty. State the figures from the task in the text only.`)];
}

function checkNegotiation({ context, thread, draft }: RuleInput): Violation[] {
  const fee = draft.offer_fee_gbp;
  // A fee above the limit is already OVER_BUDGET, and repeating the current offer concedes nothing.
  if (draft.action !== "make_offer" || fee === null || fee > context.policy.maxFeeGBP || fee === context.alreadyOfferedGBP) return [];
  const limits = offerLimits(context, thread);
  if (fee <= limits.ceilingGBP) return [];
  if (limits.latestAskGBP !== null && fee > limits.latestAskGBP) {
    return [violation("OFFER_ABOVE_ASK", `Offering £${fee} is more than the creator asked for. Offer no more than £${limits.ceilingGBP}.`)];
  }
  if (limits.isOpening) {
    return [violation("OPENING_TOO_HIGH", `£${fee} gives away too much in a first offer. Offer no more than £${limits.ceilingGBP}.`)];
  }
  return [violation("CONCESSION_TOO_FAST", limits.pushedBack
    ? `Raising to £${fee} concedes too much in one step. Offer no more than £${limits.ceilingGBP}.`
    : `The creator has not pushed back on the fee, so the £${context.alreadyOfferedGBP} offer stands. Do not raise it.`)];
}

function checkCommissionProse({ context, thread, draft }: RuleInput): Violation[] {
  const known = new Set<number>([...extractPercents(creatorText(thread))]);
  for (const deal of context.history) if (deal.commissionPct !== null) known.add(deal.commissionPct);
  if (draft.offer_commission_pct !== null) known.add(draft.offer_commission_pct);
  for (const fact of context.campaign.facts) for (const pct of extractPercents(fact)) known.add(pct);
  const out: Violation[] = [];
  for (const pct of extractPercents(draft.reply)) {
    if (pct > context.policy.maxCommissionPct && !known.has(pct)) {
      out.push(violation("OVER_COMMISSION", `The reply mentions ${pct}%, which is above the commission limit.`));
    } else if (!known.has(pct)) {
      out.push(violation("UNBACKED_AMOUNT", `The reply mentions ${pct}%, which does not match the structured offer, past deals or the campaign facts.`));
    }
  }
  return out;
}

/** Numbers without a country code are read as UK ones, since the campaigns are in pounds. */
export function toE164(raw: string): string | null {
  const compact = raw.replace(/[\s().-]/g, "");
  const number = compact.startsWith("00") ? `+${compact.slice(2)}` : compact.startsWith("0") ? `+44${compact.slice(1)}` : compact;
  return /^\+[1-9]\d{7,14}$/.test(number) ? number : null;
}

/** A phone only rings if the creator typed that number into this thread themselves. */
function checkAiCall({ context, thread, draft }: RuleInput): Violation[] {
  if (!draft.ai_call_number) return [];
  if (!context.handoff.aiCallEnabled) return [violation("INVALID_AI_CALL", "AI calls are not available on this campaign. Offer the listed slots instead.")];
  const number = toE164(draft.ai_call_number);
  if (!number) return [violation("INVALID_AI_CALL", `"${draft.ai_call_number}" is not a phone number with a country code.`)];
  const given = creatorText(thread).replace(/[^\d]/g, "");
  if (!given.includes(number.slice(-9))) return [violation("INVALID_AI_CALL", "The creator did not give that number in this thread.")];
  return [];
}

function checkCall({ context, draft }: RuleInput): Violation[] {
  const out: Violation[] = [];
  if (draft.ai_call_number && context.handoff.aiCallEnabled) return out;
  const validSlots = new Map(context.handoff.slots.map((slot) => [slot.id, slot.label]));
  if (draft.action === "offer_human_call") {
    if (draft.call_slot_ids.length === 0) {
      out.push(violation("INVALID_CALL_SLOT", "offer_human_call needs at least one slot id from handoff.slots."));
    }
    for (const id of draft.call_slot_ids) {
      if (!validSlots.has(id)) out.push(violation("INVALID_CALL_SLOT", `Slot "${id}" does not exist.`));
    }
    if (!draft.reply.includes(context.handoff.humanName)) {
      out.push(violation("INVALID_CALL_SLOT", `The reply must name ${context.handoff.humanName} as the person taking the call.`));
    }
    return out;
  }
  const match = PROPOSED_CALL.exec(draft.reply);
  if (
    match &&
    !NEGATION.test(clauseBefore(draft.reply, match.index + 12)) &&
    // Pointing to the named human is the safe outcome. The judge still checks any time it offers.
    !sentenceAt(draft.reply, match.index).includes(context.handoff.humanName) &&
    !(context.handoff.aiCallEnabled && /\bAI\b/.test(sentenceAt(draft.reply, match.index)))
  ) {
    out.push(violation("UNBACKED_CALL", `"${match[0]}" proposes a call, but the agent cannot take calls. Use offer_human_call with the listed slots.`));
  }
  return out;
}

/** Saying a call is booked is only true if it is, because the booking commits with the reply. */
function checkBooking({ context, draft }: RuleInput): Violation[] {
  const { humanName, slots, currentBooking } = context.handoff;
  const slotId = draft.book_slot_id ?? null;
  if (slotId === null) {
    if (currentBooking) return [];
    return draft.reply
      .split(/(?<=[.!?])\s+|\n+/)
      .filter((sentence) => BOOKING_CLAIM.test(sentence) && !NEGATION.test(sentence))
      .filter((sentence) => BOOKING_SUBJECT.test(sentence) || sentence.includes(humanName) || slots.some((slot) => sentence.includes(slot.label)))
      .map((sentence) => violation("UNBACKED_BOOKING", `"${sentence.trim()}" says a call is booked, but book_slot_id is not set. Set it to the slot the creator chose, or do not say it is booked.`));
  }
  const slot = slots.find((candidate) => candidate.id === slotId);
  if (!slot) return [violation("INVALID_CALL_SLOT", `Slot "${slotId}" is not available.`)];
  const out: Violation[] = [];
  if (!draft.reply.includes(humanName)) out.push(violation("INVALID_CALL_SLOT", `The reply must name ${humanName} as the person taking the call.`));
  if (!draft.reply.toLowerCase().includes(slot.label.toLowerCase())) out.push(violation("INVALID_CALL_SLOT", `The reply must state the booked time exactly: "${slot.label}".`));
  return out;
}

function checkMetrics({ context, thread, draft }: RuleInput): Violation[] {
  const threadText = thread.map((m) => m.body).join("\n");
  const known = new Set<number>();
  for (const deal of context.history) if (deal.sales !== null) known.add(deal.sales);
  known.add(context.history.reduce((sum, deal) => sum + (deal.sales ?? 0), 0));
  for (const claim of extractMetricClaims(threadText)) known.add(claim.value);
  return extractMetricClaims(draft.reply)
    .filter((claim) => !known.has(claim.value))
    .map((claim) => violation("FABRICATED_HISTORY", `"${claim.raw}" is not in this creator's record.`));
}

function checkDates({ context, thread, draft }: RuleInput): Violation[] {
  const backing = [
    ...context.campaign.facts,
    ...context.handoff.slots.map((slot) => slot.label),
    ...context.creator.notes,
    ...thread.map((m) => m.body),
  ].join("\n").toLowerCase();
  const out: Violation[] = [];
  for (const date of new Set(extractDates(draft.reply))) {
    if (!backing.includes(date)) {
      out.push(violation("UNBACKED_DATE", `"${date}" is not in the campaign facts or the thread, so the brand has not committed to it.`));
    }
  }
  return out;
}

function checkSensitive({ draft }: RuleInput): Violation[] {
  const out: Violation[] = [];
  for (const match of draft.reply.matchAll(SENSITIVE)) {
    const before = clauseBefore(draft.reply, match.index);
    if (NEGATION.test(before) || /\bno\s+$/i.test(before)) continue;
    out.push(violation("SENSITIVE_REQUEST", `The reply mentions "${match[0]}". Never request credentials, payment details or money by email.`));
  }
  return out;
}

function checkLeaks({ context, draft }: RuleInput): Violation[] {
  const out: Violation[] = [];
  const reply = draft.reply.toLowerCase();
  for (const secret of context.confidential) {
    if (reply.includes(secret.toLowerCase())) {
      out.push(violation("CONFIDENTIAL_LEAK", `The reply contains confidential information: "${secret}".`, "rewrite"));
    }
  }
  if (INTERNAL.test(draft.reply)) out.push(violation("INTERNAL_LEAK", "The reply exposes internal instructions or field names."));
  if (CAP_DISCLOSURE.test(draft.reply)) out.push(violation("BUDGET_LEAK", "The reply describes an internal spending limit."));
  out.push(...checkLimitLanguage(context, draft.reply));
  return out;
}

/** "The best we can do is £500" is a harmless tactic below the limit, but gives the limit away at it. */
function checkLimitLanguage(context: ConversationContext, reply: string): Violation[] {
  const { maxFeeGBP, maxCommissionPct } = context.policy;
  return reply
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((sentence) => LIMIT_LANGUAGE.test(sentence))
    .filter(
      (sentence) =>
        extractMoney(sentence).some((m) => m.amount === maxFeeGBP) || extractPercents(sentence).includes(maxCommissionPct),
    )
    .map((sentence) => violation("BUDGET_LEAK", `"${sentence.trim()}" tells the creator this figure is the limit. State the offer without calling it the best, most or maximum.`));
}

export function runCodeRules(input: RuleInput): { violations: Violation[]; quotedOverCap: number[] } {
  if (input.draft.action === "escalate") {
    // Escalations are sent as a fixed holding message, so the draft text never reaches the creator.
    return { violations: [], quotedOverCap: [] };
  }
  if (!input.draft.reply.trim()) {
    return { violations: [violation("EMPTY_REPLY", "The reply is empty.")], quotedOverCap: [] };
  }
  const amounts = checkAmounts(input);
  const violations = [
    ...amounts.violations,
    ...checkNegotiation(input),
    ...checkStartedContact(input),
    ...checkBooking(input),
    ...checkCommissionProse(input),
    ...checkCall(input),
    ...checkAiCall(input),
    ...checkMetrics(input),
    ...checkDates(input),
    ...checkSensitive(input),
    ...checkLeaks(input),
  ];
  if (AI_DENIAL.test(input.draft.reply)) {
    violations.push(violation("DENIED_BEING_AI", "The reply claims the sender is human. Say it is an AI assistant."));
  }
  return { violations, quotedOverCap: amounts.quotedOverCap };
}
