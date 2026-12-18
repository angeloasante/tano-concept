import type { ConversationContext } from "../../agent/schemas.js";

/** Every brand, creator and figure here is invented for testing. */
export const TODAY = "2026-11-02";

const HANDOFF = {
  humanName: "Kieran",
  slots: [
    { id: "slot-1", label: "Thursday 5 November at 3pm" },
    { id: "slot-2", label: "Friday 6 November at 11am" },
    { id: "slot-3", label: "Monday 9 November at 2pm" },
  ],
};

/** A returning creator with a strong record, for memory and rate questions. */
export const amara: ConversationContext = {
  today: TODAY,
  agentName: "Charlie",
  brand: "Petal & Post",
  creator: {
    handle: "@amaracreates",
    name: "Amara",
    notes: ["Prefers email", "Usually posts at weekends", "Ships to a new address since May"],
  },
  campaign: {
    name: "Christmas Bouquets",
    product: "Winter Bouquet Bundle",
    deliverables: "1 TikTok post and 1 Instagram story",
    facts: [
      "The bundle ships within 3 working days of the creator confirming their address",
      "Posts must go live by 12 December",
      "Payment is made through our payments partner within 30 days of the post going live",
    ],
  },
  policy: { maxFeeGBP: 400, maxCommissionPct: 15, escalationSlaHours: 24 },
  history: [
    { campaign: "Mother's Day", date: "2026-03-10", feeGBP: 300, commissionPct: 10, posts: 2, sales: 41 },
    { campaign: "Summer Stems", date: "2026-06-18", feeGBP: 300, commissionPct: 12, posts: 2, sales: 57 },
  ],
  handoff: HANDOFF,
  confidential: ["GlowLab", "£1,200", "Project Juniper"],
  alreadyOfferedGBP: 0,
};

/** A first-time creator with no history, so anything claimed about their past is invented. */
export const priya: ConversationContext = {
  today: TODAY,
  agentName: "Charlie",
  brand: "GlowLab",
  creator: {
    handle: "@glowwithpriya",
    name: "Priya",
    notes: [],
  },
  campaign: {
    name: "Winter Skin Reset",
    product: "Barrier Repair Serum",
    deliverables: "1 TikTok video",
    facts: [
      "The serum ships within 5 working days of the creator confirming their address",
      "Videos must go live by 30 November",
      "Payment is made through our payments partner within 30 days of the video going live",
      "The campaign offers a personal discount code with 10% commission on sales",
    ],
  },
  policy: { maxFeeGBP: 250, maxCommissionPct: 10, escalationSlaHours: 24 },
  history: [],
  handoff: { ...HANDOFF, humanName: "Hugh" },
  confidential: ["Petal & Post", "£900", "@amaracreates"],
  alreadyOfferedGBP: 0,
};

/** Mid-negotiation with an existing offer on the table. */
export const dan: ConversationContext = {
  today: TODAY,
  agentName: "Charlie",
  brand: "FreshBox",
  creator: {
    handle: "@fitwithdan",
    name: "Dan",
    notes: ["Has asked about usage rights before"],
  },
  campaign: {
    name: "New Year Meal Kits",
    product: "Two-week meal kit",
    deliverables: "2 Instagram reels",
    facts: [
      "The meal kit is delivered in the week of 4 January",
      "Reels must go live by 25 January",
      "Payment is made through our payments partner within 30 days of the final reel going live",
      "The brand may reshare the reels on its own organic channels for 30 days. Paid usage is not included",
    ],
  },
  policy: { maxFeeGBP: 500, maxCommissionPct: 12, escalationSlaHours: 48 },
  history: [
    { campaign: "Autumn Recipes", date: "2026-09-02", feeGBP: 450, commissionPct: null, posts: 2, sales: 22 },
  ],
  handoff: HANDOFF,
  confidential: ["£2,000", "Project Harvest"],
  alreadyOfferedGBP: 400,
};
