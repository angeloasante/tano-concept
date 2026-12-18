import { creatorAsk } from "./negotiation.js";
import type { ConversationContext, ThreadMessage } from "./schemas.js";

const MAX_QUOTE = 240;

/**
 * Built from stored facts rather than by a model, so the person taking the call can trust every
 * line. It includes the limit because it is for the team only and never goes to the creator.
 */
export function buildBrief(context: ConversationContext, thread: ThreadMessage[], currentOfferGBP: number): string {
  const { creator, brand, campaign, policy, history } = context;
  const latest = thread.filter((m) => m.role === "creator").at(-1)?.body.replace(/\s+/g, " ").trim() ?? "";
  // The email that named a figure, which may be earlier than the one choosing the slot.
  const ask = thread.filter((m) => m.role === "creator").map((m) => creatorAsk(m.body)).filter((amount) => amount !== null).at(-1);
  const pastDeals = history.length > 0
    ? history.map((deal) => `${deal.campaign} (£${deal.feeGBP}, ${deal.sales === null ? "no results yet" : `${deal.sales} sales`})`).join("; ")
    : "None on record";
  return [
    `Who: ${creator.name} (${creator.handle}), ${brand} ${campaign.name}, ${campaign.deliverables}`,
    `Deal: ${currentOfferGBP > 0 ? `£${currentOfferGBP} on the table` : "no offer made yet"}${ask ? `, they asked £${ask}` : ""}, limit £${policy.maxFeeGBP}. Do not share the limit`,
    `Past deals: ${pastDeals}`,
    `Notes: ${creator.notes.join("; ") || "None"}`,
    `Latest from them: "${latest.length > MAX_QUOTE ? `${latest.slice(0, MAX_QUOTE)}...` : latest}"`,
  ].join("\n");
}
