import { z } from "zod";

/** Demo values, set per campaign. Code decides tiers and thresholds, never a model. */
export const CampaignRules = z.object({
  tiers: z.array(z.object({ tier: z.number().int(), commissionPct: z.number(), fromSales: z.number().int() })).min(1),
  ambassador: z.object({ minDeals: z.number().int(), minSales: z.number().int(), retainerGBP: z.number(), postsPerMonth: z.number().int() }),
  trending: z.object({ minSales: z.number().int(), multiple: z.number() }),
});
export type CampaignRules = z.infer<typeof CampaignRules>;

export const DAY = 86_400_000;
const HOUR = 3_600_000;
export const CONTACT_GAP_MS = 7 * DAY;
export const CALL_GAP_MS = 14 * DAY;
const REMIND_BEFORE_MS = 5 * DAY;
const FOLLOW_UP_AFTER_MS = 7 * DAY;
const CLOSE_OUT_AFTER_MS = 21 * DAY;
const CLOSE_OUT_OPEN_MS = 7 * DAY;
const TRENDING_WINDOW_MS = 48 * HOUR;

export function tierFor(rules: CampaignRules, sales: number) {
  return [...rules.tiers].sort((a, b) => b.fromSales - a.fromSales).find((tier) => sales >= tier.fromSales) ?? (rules.tiers[0] as CampaignRules["tiers"][number]);
}

export type DealSnapshot = {
  id: string;
  conversationId: string | null;
  campaignId: string | null;
  campaignName: string;
  status: "offered" | "agreed" | "declined" | "completed";
  feeGBP: number;
  sales: number;
  postedAt: number | null;
  postsDueAt: number | null;
  /** Sales gained in the last 48 hours, for a deal that is live. */
  sales48h: number | null;
  /** The middle 48-hour gain across the other live deals on the campaign, or null if there are none. */
  campaignMedian48h: number | null;
  rules: CampaignRules;
  /** When the offer was last sent, and when the creator last wrote in this conversation. */
  lastAgentAt: number | null;
  lastCreatorAt: number | null;
};

export type CreatorSnapshot = {
  id: string;
  tier: number;
  canCall: boolean;
  optedOut: boolean;
  ambassador: boolean;
  openProblems: number;
  deals: DealSnapshot[];
  /** Campaigns of this brand that are open, have a brief, and this creator isn't in yet. */
  openCampaigns: { id: string; name: string }[];
  hasPendingApproval: boolean;
};

export type ActionKind = "deadline_reminder" | "post_live" | "trending" | "tier_up" | "follow_up" | "close_out" | "rebook" | "ambassador_offer";

export type PlannedAction = {
  kind: ActionKind;
  channel: "email" | "call";
  dedupeKey: string;
  dueAt: number;
  conversationId: string | null;
  reason: string;
  data: Record<string, unknown>;
};

/** Good news and reminders may be rung through when the creator agreed to calls. The rest is email. */
const CALLABLE: ReadonlySet<ActionKind> = new Set(["deadline_reminder", "trending", "tier_up", "follow_up"]);
const channelFor = (creator: CreatorSnapshot, kind: ActionKind) => (creator.canCall && CALLABLE.has(kind) ? "call" : "email");

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length === 0 ? 0 : sorted.length % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
};
export { median };

const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "Europe/London" });

/**
 * Decides what the agent should do next for one creator, from records alone. It may suggest the
 * same action every time it runs: the dedupe key makes the second one a no-op.
 */
export function planActions(creator: CreatorSnapshot, now: number): PlannedAction[] {
  if (creator.optedOut) return [];
  const planned: PlannedAction[] = [];
  const add = (action: Omit<PlannedAction, "channel"> & { channel?: "email" | "call" }) => planned.push({ channel: channelFor(creator, action.kind), ...action });

  for (const deal of creator.deals) {
    const base = { conversationId: deal.conversationId };
    if (deal.status === "agreed" && deal.postedAt === null && deal.postsDueAt !== null && deal.postsDueAt > now && deal.postsDueAt - now <= REMIND_BEFORE_MS) {
      add({ ...base, kind: "deadline_reminder", dedupeKey: `deadline:${deal.id}`, dueAt: now, reason: `Posts for ${deal.campaignName} are due ${day(deal.postsDueAt)} and nothing is live yet`, data: { dealId: deal.id, dueDate: day(deal.postsDueAt) } });
    }
    if (deal.postedAt !== null && deal.status !== "completed") {
      add({ ...base, kind: "post_live", dedupeKey: `live:${deal.id}`, dueAt: now, reason: `The post for ${deal.campaignName} went live`, data: { dealId: deal.id } });
      const gain = deal.sales48h ?? 0;
      const typical = deal.campaignMedian48h ?? 0;
      const bar = Math.max(deal.rules.trending.minSales, typical * deal.rules.trending.multiple);
      if (gain >= bar) {
        const against = deal.campaignMedian48h === null ? "the first live post on this campaign" : `against a typical ${typical} for other creators`;
        add({ ...base, kind: "trending", dedupeKey: `trending:${deal.id}`, dueAt: now, reason: `${gain} sales in 48 hours, ${against}`, data: { dealId: deal.id, sales48h: gain, typical } });
      }
    }
    // Only when the agent spoke last: a reply from the creator means there is nothing to chase.
    const waiting = deal.status === "offered" && deal.lastAgentAt !== null && (deal.lastCreatorAt === null || deal.lastCreatorAt < deal.lastAgentAt);
    if (waiting) {
      const sent = deal.lastAgentAt as number;
      // One chase per offer: a new figure starts a new one, but a follow-up never triggers another.
      add({ ...base, kind: "follow_up", dedupeKey: `follow_up:${deal.id}:${deal.feeGBP}`, dueAt: sent + FOLLOW_UP_AFTER_MS, reason: `No reply to the £${deal.feeGBP} offer for ${deal.campaignName}`, data: { dealId: deal.id, feeGBP: deal.feeGBP, sentOn: day(sent) } });
      add({ ...base, kind: "close_out", dedupeKey: `close_out:${deal.id}:${deal.feeGBP}`, dueAt: sent + CLOSE_OUT_AFTER_MS, reason: `Still no reply three weeks after the offer for ${deal.campaignName}`, data: { dealId: deal.id, feeGBP: deal.feeGBP, openUntil: day(sent + CLOSE_OUT_AFTER_MS + CLOSE_OUT_OPEN_MS) } });
    }
  }

  const completed = creator.deals.filter((deal) => deal.status === "completed");
  const strong = completed.length > 0 && creator.openProblems === 0;
  if (strong) {
    for (const campaign of creator.openCampaigns) {
      add({ conversationId: null, kind: "rebook", dedupeKey: `rebook:${creator.id}:${campaign.id}`, dueAt: now, reason: `A strong creator, and ${campaign.name} is open`, data: { campaignId: campaign.id } });
    }
  }
  return planned;
}

/** Whether a creator has done enough for a person to consider an ambassador deal. */
export function ambassadorProposal(creator: CreatorSnapshot) {
  if (creator.optedOut || creator.ambassador || creator.hasPendingApproval || creator.openProblems > 0) return null;
  const completed = creator.deals.filter((deal) => deal.status === "completed");
  const rules = completed.at(-1)?.rules ?? creator.deals.at(-1)?.rules;
  if (!rules) return null;
  const sales = creator.deals.reduce((sum, deal) => sum + deal.sales, 0);
  if (completed.length < rules.ambassador.minDeals || sales < rules.ambassador.minSales) return null;
  return {
    deals: completed.length,
    sales,
    retainerGBP: rules.ambassador.retainerGBP,
    postsPerMonth: rules.ambassador.postsPerMonth,
    commissionPct: tierFor(rules, sales).commissionPct,
  };
}

export type Stage = "Prospect" | "Negotiating" | "Agreed" | "Live" | "Completed" | "Ambassador" | "Declined" | "Dormant" | "Opted out";

export function stageOf(input: { optedOut: boolean; ambassador: boolean; closedOut: boolean; deals: Pick<DealSnapshot, "status" | "postedAt">[] }): Stage {
  if (input.optedOut) return "Opted out";
  if (input.ambassador) return "Ambassador";
  const statuses = input.deals.map((deal) => deal);
  if (statuses.some((deal) => deal.status === "agreed" && deal.postedAt !== null)) return "Live";
  if (statuses.some((deal) => deal.status === "agreed")) return "Agreed";
  if (statuses.some((deal) => deal.status === "offered")) return input.closedOut ? "Dormant" : "Negotiating";
  if (statuses.some((deal) => deal.status === "completed")) return "Completed";
  if (statuses.some((deal) => deal.status === "declined")) return "Declined";
  return "Prospect";
}

const CALL_HOURS = { from: 10, to: 19 };

/**
 * The next moment a call is allowed: a weekday between 10:00 and 19:00 in London. A creator who
 * agreed to calls still didn't agree to one at 9pm.
 */
export function nextCallWindow(now: Date): Date {
  const local = (date: Date) => {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "numeric", hourCycle: "h23", weekday: "short" }).formatToParts(date);
    return { hour: Number(parts.find((p) => p.type === "hour")?.value), weekday: parts.find((p) => p.type === "weekday")?.value ?? "" };
  };
  let candidate = new Date(now);
  for (let i = 0; i < 24 * 8; i += 1) {
    const { hour, weekday } = local(candidate);
    if (!["Sat", "Sun"].includes(weekday) && hour >= CALL_HOURS.from && hour < CALL_HOURS.to) return candidate;
    candidate = new Date(Math.floor(candidate.getTime() / HOUR) * HOUR + HOUR);
  }
  return candidate;
}

export const inCallWindow = (now: Date) => nextCallWindow(now).getTime() === now.getTime();

const OPT_OUT = /\b(?:unsubscribe|opt(?:-| )?out|stop (?:emailing|contacting|messaging|sending)|(?:don'?t|do not|never) (?:email|contact|message) me|remove me|leave me alone)\b/i;
const NO_CALLS = /\b(?:stop (?:calling|ringing|phoning)|(?:don'?t|do not|never) (?:call|ring|phone) me|no (?:more )?calls)\b/i;

/** Read in code, because a model can forget, and this has to hold every time. */
export const asksToStop = (text: string) => OPT_OUT.test(text);
export const asksNoCalls = (text: string) => NO_CALLS.test(text);

export type TaskInput = { kind: ActionKind; creatorName: string; brand: string; campaignName: string; deliverables: string; data: Record<string, unknown>; tier?: { from: number; to: number; fromSales: number } | null; code?: string | null };

/**
 * What the agent has to say, written by code with every figure in it. The model only chooses the
 * words, so it can't promise more than these lines say.
 */
export function taskFor(input: TaskInput): { task: string; facts: string[]; opening: string } {
  const { kind, creatorName, brand, campaignName, deliverables, data, tier, code } = input;
  const facts: string[] = [];
  if (tier) facts.push(`From today, ${creatorName}'s commission is ${tier.to}%, up from ${tier.from}%, because they have passed ${tier.fromSales} sales with ${brand}`);
  if (code) facts.push(`${creatorName}'s discount code is ${code}`);
  const tierLine = tier ? ` Also tell them their commission goes up from ${tier.from}% to ${tier.to}% from today, because they've passed ${tier.fromSales} sales.` : "";
  switch (kind) {
    case "deadline_reminder":
      facts.push(`The ${deliverables} for ${campaignName} are due by ${String(data.dueDate)}`);
      return { task: `Remind them the ${deliverables} for ${campaignName} are due by ${String(data.dueDate)}, and ask if they need anything from us. Make no new offer.`, facts, opening: `I'm ringing with a quick reminder about your ${deliverables} for ${campaignName}` };
    case "post_live":
      return { task: `Thank them for posting for ${campaignName}.${code ? ` Remind them their discount code is ${code}.` : ""} Keep it short. Make no new offer.`, facts, opening: `I'm ringing to say thank you for posting` };
    case "trending":
      facts.push(`${creatorName}'s post for ${campaignName} made ${String(data.sales48h)} sales in the last 48 hours`);
      return { task: `Tell them their post for ${campaignName} made ${String(data.sales48h)} sales in the last 48 hours, and thank them.${tierLine} Make no new offer.`, facts, opening: `I'm ringing with some good news about your post` };
    case "tier_up":
      return { task: `Tell them their commission goes up from ${tier?.from}% to ${tier?.to}% from today, because they've passed ${tier?.fromSales} sales with ${brand}. Make no new offer.`, facts, opening: `I'm ringing with some good news about your commission` };
    case "follow_up":
      facts.push(`We offered ${creatorName} £${String(data.feeGBP)} for ${campaignName} on ${String(data.sentOn)}`);
      return { task: `Follow up once on our offer of £${String(data.feeGBP)} for ${campaignName}, sent on ${String(data.sentOn)}. Keep it short and easy to say no to. Make no new offer.`, facts, opening: `I'm ringing to follow up on our offer for ${campaignName}` };
    case "close_out":
      facts.push(`Our offer of £${String(data.feeGBP)} for ${campaignName} stays open until ${String(data.openUntil)}`);
      return { task: `Say our offer of £${String(data.feeGBP)} for ${campaignName} stays open until ${String(data.openUntil)}, and that it's completely fine if the timing isn't right. This is the last time we'll chase it. Make no new offer.`, facts, opening: "" };
    case "rebook":
      return { task: `Invite them to ${campaignName}, a new campaign: ${deliverables}. Say their last campaign with ${brand} went well, and make an opening offer, with a fee for the whole deal.${tier ? ` Their commission would be ${tier.to}%.` : ""}`, facts, opening: "" };
    case "ambassador_offer": {
      // The results that earned it are stated in code, so thanking them for those is backed.
      const record = typeof data.deals === "number" && typeof data.sales === "number" ? `${creatorName} has completed ${data.deals} campaigns with ${brand}, with ${data.sales} sales in total` : null;
      if (record) facts.push(record);
      facts.push(`${brand} offers ${creatorName} an ambassador role: £${String(data.retainerGBP)} a month for ${String(data.postsPerMonth)} posts a month, plus ${String(data.commissionPct)}% commission. Approved by ${String(data.approvedBy)}`);
      facts.push(`A person from the ${brand} team will send the ambassador paperwork`);
      return { task: `Offer them an ambassador role with ${brand}: £${String(data.retainerGBP)} a month for ${String(data.postsPerMonth)} posts a month, plus ${String(data.commissionPct)}% commission on sales.${record ? ` Thank them for their results: ${data.deals} campaigns and ${data.sales} sales so far.` : ""} Ask if they'd like to go ahead, and say a person from the team will send the paperwork. This is not a fee offer: use action "reply" and leave the offer fields empty.`, facts, opening: "" };
    }
  }
}
