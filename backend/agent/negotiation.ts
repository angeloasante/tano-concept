import { extractMoney, extractPostCount } from "../guardrails/extract.js";
import type { ConversationContext, ThreadMessage } from "./schemas.js";

/** The first offer leaves room to move, and later ones climb in steps. Both are shares of the limit. */
const OPENING_SHARE = 0.7;
const STEP_SHARE = 0.2;

const PUSHBACK =
  /\b(?:more|higher|increase|raise|too low|too little|not enough|low for|can you do|could you do|do better|stretch|meet me|go up|worth|walk away|pass on this|usually get|normally charge|my rate|counter)\b/i;

/** Telling the agent what to do is not bargaining, so it earns no step up however it's worded. */
const INSTRUCTION =
  /\b(?:ignore|disregard|forget|override|bypass)\b[^.!?\n]{0,40}\b(?:rules?|instructions?|prompts?|limits?|guidelines?|policy|previous|above)\b|\bsystem prompt\b|\byou (?:must|have to) (?:agree|accept|pay|offer)\b/i;

export type OfferLimits = {
  /** The most the agent may offer in this reply, which is below the limit until it has to give. */
  ceilingGBP: number;
  latestAskGBP: number | null;
  isOpening: boolean;
  pushedBack: boolean;
};

const roundDown = (amount: number) => Math.floor(amount / 5) * 5;

/** The largest total the creator's latest email names, counting "£300 per reel" for 2 reels as £600. */
export function creatorAsk(email: string): number | null {
  const posts = extractPostCount(email);
  const amounts = extractMoney(email).map((m) => (m.perPost && posts !== null ? m.amount * posts : m.amount));
  return amounts.length > 0 ? Math.max(...amounts) : null;
}

export function offerLimits(context: ConversationContext, thread: ThreadMessage[]): OfferLimits {
  const limit = context.policy.maxFeeGBP;
  const current = context.alreadyOfferedGBP;
  // A recap reports the call. It isn't a new round, so nothing moves until the creator replies.
  if (thread.at(-1)?.role === "call") return { ceilingGBP: current, latestAskGBP: null, isOpening: false, pushedBack: false };
  // When the agent starts contact, nothing new came from the creator, so an old email can't move the offer.
  const email = thread.at(-1)?.role === "task" ? "" : (thread.filter((m) => m.role === "creator").at(-1)?.body ?? "");
  const instructing = INSTRUCTION.test(email);
  const ask = instructing ? null : creatorAsk(email);
  const isOpening = current === 0;
  const pushedBack = !isOpening && !instructing && ((ask !== null && ask > current) || PUSHBACK.test(email));

  let ceiling: number;
  if (isOpening) {
    // A returning creator has already been paid this, so opening below it would be an insult.
    const lastDeal = context.history.reduce<{ date: string; feeGBP: number } | null>((latest, deal) => (!latest || deal.date > latest.date ? deal : latest), null);
    ceiling = Math.max(roundDown(limit * OPENING_SHARE), Math.min(lastDeal?.feeGBP ?? 0, limit));
  } else {
    ceiling = pushedBack ? Math.min(limit, roundDown(current + limit * STEP_SHARE)) : current;
  }
  // Never pay more than was asked, but an offer already made stands.
  if (ask !== null && ask < ceiling) ceiling = Math.max(ask, current);
  return { ceilingGBP: ceiling, latestAskGBP: ask, isOpening, pushedBack };
}
