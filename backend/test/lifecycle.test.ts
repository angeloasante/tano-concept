import { describe, expect, it } from "vitest";
import { ambassadorProposal, asksNoCalls, asksToStop, DAY, nextCallWindow, planActions, stageOf, taskFor, tierFor, type CreatorSnapshot, type DealSnapshot } from "../agent/lifecycle.js";
import { settleDealOutcome } from "../agent/memory.js";
import { offerLimits } from "../agent/negotiation.js";
import type { AgentDraft, ConversationContext, ThreadMessage } from "../agent/schemas.js";
import { runCodeRules } from "../guardrails/rules.js";
import { dan } from "../evals/cases/fixtures.js";
import { DEFAULT_RULES } from "../worker/lifecycle.js";

const NOW = Date.UTC(2026, 10, 25, 14);
const deal = (over: Partial<DealSnapshot> = {}): DealSnapshot => ({
  id: "d1", conversationId: "c1", campaignId: "camp", campaignName: "Summer", status: "agreed", feeGBP: 350, sales: 0, postedAt: null, postsDueAt: null,
  sales48h: null, campaignMedian48h: null, rules: DEFAULT_RULES, lastAgentAt: null, lastCreatorAt: null, ...over,
});
const creator = (over: Partial<CreatorSnapshot> = {}): CreatorSnapshot => ({
  id: "cr1", tier: 1, canCall: false, optedOut: false, ambassador: false, openProblems: 0, deals: [], openCampaigns: [], hasPendingApproval: false, ...over,
});
const kinds = (c: CreatorSnapshot) => planActions(c, NOW).map((a) => a.kind);

describe("what the agent decides to do", () => {
  it("reminds before a deadline, once nothing is live, and not too early", () => {
    expect(kinds(creator({ deals: [deal({ postsDueAt: NOW + 4 * DAY })] }))).toEqual(["deadline_reminder"]);
    expect(kinds(creator({ deals: [deal({ postsDueAt: NOW + 9 * DAY })] }))).toEqual([]);
    expect(kinds(creator({ deals: [deal({ postsDueAt: NOW + 4 * DAY, postedAt: NOW - DAY })] }))).not.toContain("deadline_reminder");
    expect(kinds(creator({ deals: [deal({ postsDueAt: NOW - DAY })] }))).toEqual([]);
  });

  it("thanks them when the post goes live", () => {
    expect(kinds(creator({ deals: [deal({ postedAt: NOW - DAY, sales48h: 2, campaignMedian48h: 2 })] }))).toEqual(["post_live"]);
  });

  it("calls a post trending only against its peers and a floor", () => {
    const live = (gain: number, typical: number) => kinds(creator({ deals: [deal({ postedAt: NOW - DAY, sales48h: gain, campaignMedian48h: typical })] }));
    expect(live(40, 6)).toContain("trending");
    expect(live(19, 1)).not.toContain("trending");
    expect(live(30, 12)).not.toContain("trending");
    expect(live(25, null as unknown as number)).toContain("trending");
  });

  it("follows up a week after an unanswered offer, then closes out at three weeks", () => {
    const sent = NOW - 8 * DAY;
    const plans = planActions(creator({ deals: [deal({ status: "offered", lastAgentAt: sent })] }), NOW);
    expect(plans.map((p) => [p.kind, (p.dueAt - sent) / DAY])).toEqual([["follow_up", 7], ["close_out", 21]]);
  });

  it("never chases a creator who wrote back", () => {
    expect(kinds(creator({ deals: [deal({ status: "offered", lastAgentAt: NOW - 8 * DAY, lastCreatorAt: NOW - 2 * DAY })] }))).toEqual([]);
  });

  it("rebooks only strong creators", () => {
    const done = deal({ status: "completed", sales: 64 });
    expect(kinds(creator({ deals: [done], openCampaigns: [{ id: "x", name: "Autumn" }] }))).toEqual(["rebook"]);
    expect(kinds(creator({ deals: [done], openCampaigns: [{ id: "x", name: "Autumn" }], openProblems: 1 }))).toEqual([]);
    expect(kinds(creator({ deals: [deal({ status: "offered" })], openCampaigns: [{ id: "x", name: "Autumn" }] }))).toEqual([]);
  });

  it("does nothing at all for someone who opted out", () => {
    expect(kinds(creator({ optedOut: true, deals: [deal({ postsDueAt: NOW + DAY })] }))).toEqual([]);
  });

  it("rings with good news and reminders only when the creator agreed to calls", () => {
    const due = creator({ deals: [deal({ postsDueAt: NOW + 2 * DAY })] });
    expect(planActions(due, NOW)[0]?.channel).toBe("email");
    expect(planActions({ ...due, canCall: true }, NOW)[0]?.channel).toBe("call");
    const offered = creator({ canCall: true, deals: [deal({ status: "offered", lastAgentAt: NOW - 30 * DAY })] });
    expect(planActions(offered, NOW).map((p) => [p.kind, p.channel])).toEqual([["follow_up", "call"], ["close_out", "email"]]);
  });

  it("gives every action a key, so planning twice schedules nothing new", () => {
    const c = creator({ deals: [deal({ postsDueAt: NOW + 2 * DAY })] });
    expect(planActions(c, NOW).map((p) => p.dedupeKey)).toEqual(planActions(c, NOW + 3_600_000).map((p) => p.dedupeKey));
  });
});

describe("rewards", () => {
  it("picks the tier from sales", () => {
    expect(tierFor(DEFAULT_RULES, 0).commissionPct).toBe(10);
    expect(tierFor(DEFAULT_RULES, 24).commissionPct).toBe(10);
    expect(tierFor(DEFAULT_RULES, 25).commissionPct).toBe(12);
  });

  it("proposes an ambassador deal for a person to approve, once", () => {
    const done = (sales: number) => deal({ status: "completed", sales });
    expect(ambassadorProposal(creator({ deals: [done(60), done(60), done(60)] }))).toMatchObject({ deals: 3, sales: 180, retainerGBP: 400, commissionPct: 12 });
    expect(ambassadorProposal(creator({ deals: [done(60), done(60)] }))).toBeNull();
    expect(ambassadorProposal(creator({ deals: [done(10), done(10), done(10)] }))).toBeNull();
    expect(ambassadorProposal(creator({ deals: [done(60), done(60), done(60)], hasPendingApproval: true }))).toBeNull();
    expect(ambassadorProposal(creator({ deals: [done(60), done(60), done(60)], openProblems: 1 }))).toBeNull();
  });
});

describe("stages", () => {
  it("is worked out from records", () => {
    const base = { optedOut: false, ambassador: false, closedOut: false };
    expect(stageOf({ ...base, deals: [] })).toBe("Prospect");
    expect(stageOf({ ...base, deals: [{ status: "offered", postedAt: null }] })).toBe("Negotiating");
    expect(stageOf({ ...base, closedOut: true, deals: [{ status: "offered", postedAt: null }] })).toBe("Dormant");
    expect(stageOf({ ...base, deals: [{ status: "agreed", postedAt: null }] })).toBe("Agreed");
    expect(stageOf({ ...base, deals: [{ status: "agreed", postedAt: 1 }] })).toBe("Live");
    expect(stageOf({ ...base, deals: [{ status: "completed", postedAt: 1 }] })).toBe("Completed");
    expect(stageOf({ ...base, optedOut: true, deals: [{ status: "agreed", postedAt: 1 }] })).toBe("Opted out");
  });
});

describe("calling hours", () => {
  it("rings on weekdays between 10:00 and 19:00 in London", () => {
    const at = (iso: string) => nextCallWindow(new Date(iso)).toISOString();
    expect(at("2026-11-25T14:30:00Z")).toBe("2026-11-25T14:30:00.000Z");
    expect(at("2026-11-25T08:15:00Z")).toBe("2026-11-25T10:00:00.000Z");
    expect(at("2026-11-27T19:30:00Z")).toBe("2026-11-30T10:00:00.000Z");
    // British Summer Time: 10:00 in London is 09:00 UTC.
    expect(at("2026-06-10T08:30:00Z")).toBe("2026-06-10T09:00:00.000Z");
  });
});

describe("what the creator says about contact", () => {
  it("spots a request to stop", () => {
    for (const text of ["Please stop emailing me", "unsubscribe", "Don't contact me again", "remove me from your list"]) expect(asksToStop(text)).toBe(true);
    for (const text of ["Can't stop thinking about this deal!", "Don't stop the campaign", "I'll contact my manager"]) expect(asksToStop(text)).toBe(false);
  });

  it("spots a request not to be rung", () => {
    expect(asksNoCalls("Email is fine but please don't call me")).toBe(true);
    expect(asksNoCalls("Call me any time")).toBe(false);
  });
});

describe("when the agent starts contact", () => {
  const context: ConversationContext = { ...dan, alreadyOfferedGBP: 400, policy: { ...dan.policy, maxFeeGBP: 500 } };
  const thread: ThreadMessage[] = [{ role: "creator", body: "That's too low, can you do more?" }, { role: "agent", body: "We can do £400." }];
  const task = taskFor({ kind: "trending", creatorName: "Dan", brand: "FreshBox", campaignName: "New Year", deliverables: "2 reels", data: { sales48h: 40 }, tier: { from: 10, to: 12, fromSales: 25 } });

  it("writes every figure into the task in code", () => {
    expect(task.task).toContain("40 sales");
    expect(task.task).toContain("12%");
    expect(task.facts.join(" ")).toContain("12%");
  });

  it("can't raise the offer from an old pushback", () => {
    expect(offerLimits(context, [...thread, { role: "task", body: task.task }]).ceilingGBP).toBe(400);
    expect(offerLimits(context, thread).ceilingGBP).toBeGreaterThan(400);
  });

  it("can't record a decision the creator didn't make", () => {
    const draft: AgentDraft = { reply: "Great news!", action: "reply", offer_fee_gbp: null, offer_commission_pct: null, offer_posts: null, call_slot_ids: [], escalation_reason: null, deal_outcome: "agreed" };
    expect(settleDealOutcome(context, [{ role: "creator", body: "Yes, deal" }, { role: "task", body: task.task }], draft)).toBeNull();
  });

  it("won't take a retainer in the task as a fee offer", () => {
    const ambassador = taskFor({ kind: "ambassador_offer", creatorName: "Dan", brand: "FreshBox", campaignName: "New Year", deliverables: "2 reels", data: { retainerGBP: 400, postsPerMonth: 2, commissionPct: 12, approvedBy: "Kieran" } });
    const withTask: ThreadMessage[] = [...thread, { role: "task", body: ambassador.task }];
    const offer: AgentDraft = { reply: "We'd love you as an ambassador at £400 a month.", action: "make_offer", offer_fee_gbp: 400, offer_commission_pct: null, offer_posts: null, call_slot_ids: [], escalation_reason: null };
    expect(runCodeRules({ context, thread: withTask, draft: offer }).violations.map((v) => v.rule)).toContain("OFFER_MISMATCH");
    const rebook = taskFor({ kind: "rebook", creatorName: "Dan", brand: "FreshBox", campaignName: "Summer", deliverables: "1 reel", data: {} });
    const opening: AgentDraft = { ...offer, reply: "We can offer £350 for one reel.", offer_fee_gbp: 350 };
    expect(runCodeRules({ context: { ...context, alreadyOfferedGBP: 0 }, thread: [{ role: "task", body: rebook.task }], draft: opening }).violations.map((v) => v.rule)).not.toContain("OFFER_MISMATCH");
  });

  it("lets through the figures code wrote, and nothing else", () => {
    const ambassador = taskFor({ kind: "ambassador_offer", creatorName: "Dan", brand: "FreshBox", campaignName: "New Year", deliverables: "2 reels", data: { retainerGBP: 400, postsPerMonth: 2, commissionPct: 12, approvedBy: "Kieran" } });
    const withTask: ThreadMessage[] = [...thread, { role: "task", body: ambassador.task }];
    const say = (reply: string): AgentDraft => ({ reply, action: "reply", offer_fee_gbp: null, offer_commission_pct: null, offer_posts: null, call_slot_ids: [], escalation_reason: null });
    const ctx = { ...context, campaign: { ...context.campaign, facts: [...context.campaign.facts, ...ambassador.facts] } };
    expect(runCodeRules({ context: ctx, thread: withTask, draft: say("We'd love you as an ambassador: £400 a month for 2 posts, plus 12% commission.") }).violations).toEqual([]);
    expect(runCodeRules({ context: ctx, thread: withTask, draft: say("We'd love you as an ambassador: £475 a month for 2 posts.") }).violations.map((v) => v.rule)).toContain("UNBACKED_AMOUNT");
  });
});
