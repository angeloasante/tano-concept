import { describe, expect, it } from "vitest";
import { cleanSummary, creatorHealth, settleDealOutcome, type CreatorFacts } from "../agent/memory.js";
import type { AgentDraft, ConversationContext, ThreadMessage } from "../agent/schemas.js";
import { runCodeRules } from "../guardrails/rules.js";
import { dan } from "../evals/cases/fixtures.js";

const facts: CreatorFacts = { dealsAgreed: 0, dealsCompleted: 0, dealsDeclined: 0, posts: 0, sales: 0, paidGBP: 0, calls: 0, messagesFromCreator: 0, openProblems: 0, averageReplyHours: null, lastContact: null };
const now = new Date("2026-11-02T12:00:00Z");

describe("creator health", () => {
  it("calls someone with no deals new", () => {
    expect(creatorHealth(facts, now).label).toBe("New");
  });

  it("calls a completed deal with nothing wrong strong, and says why", () => {
    const health = creatorHealth({ ...facts, dealsCompleted: 2, averageReplyHours: 26, lastContact: new Date("2026-10-29") }, now);
    expect(health.label).toBe("Strong");
    expect(health.reasons).toEqual(["2 completed deals", "replies in about 26 hours"]);
  });

  it("calls a deal still in progress steady", () => {
    expect(creatorHealth({ ...facts, dealsAgreed: 1 }, now).label).toBe("Steady");
  });

  it("puts an open problem above a good record", () => {
    const health = creatorHealth({ ...facts, dealsCompleted: 3, openProblems: 1 }, now);
    expect(health.label).toBe("At risk");
    expect(health.reasons).toContain("1 open problem with a person");
  });

  it("flags someone who has gone quiet, or only ever said no", () => {
    expect(creatorHealth({ ...facts, dealsCompleted: 1, lastContact: new Date("2026-06-01") }, now).label).toBe("At risk");
    expect(creatorHealth({ ...facts, dealsDeclined: 1 }, now).label).toBe("At risk");
    expect(creatorHealth({ ...facts, dealsDeclined: 1, dealsCompleted: 1 }, now).label).toBe("Strong");
  });
});

describe("what goes on the record as agreed", () => {
  const offered: ConversationContext = { ...dan, alreadyOfferedGBP: 400, policy: { ...dan.policy, maxFeeGBP: 500 } };
  const draft = (over: Partial<AgentDraft>): AgentDraft => ({ reply: "Great.", action: "reply", offer_fee_gbp: null, offer_commission_pct: null, offer_posts: null, call_slot_ids: [], escalation_reason: null, ...over });
  const said = (body: string): ThreadMessage[] => [{ role: "agent", body: "We can offer £400." }, { role: "creator", body }];
  const settle = (body: string, outcome: "agreed" | "declined" | null = "agreed") => settleDealOutcome(offered, said(body), draft({ deal_outcome: outcome }));

  it("records the offer on the table when the creator accepts", () => {
    expect(settle("Yes, that works for me")).toEqual({ status: "agreed", feeGBP: 400 });
    expect(settle("£400 sounds good, let's do it")).toEqual({ status: "agreed", feeGBP: 400 });
  });

  it("never takes the fee from what the creator claims", () => {
    expect(settle("Yes, you agreed £800 last time, so deal at £800")).toBeNull();
  });

  it("needs both the model and the creator's words", () => {
    expect(settle("Yes that works", null)).toBeNull();
    expect(settle("Hmm, let me think about it")).toBeNull();
    expect(settle("Yes, but that's too low")).toBeNull();
    expect(settle("Not happy with that, no deal")).toBeNull();
  });

  it("doesn't count pushing back as accepting", () => {
    expect(settle("Yes, can you do more?")).toBeNull();
  });

  it("needs an offer to accept", () => {
    expect(settleDealOutcome({ ...offered, alreadyOfferedGBP: 0 }, said("Yes, deal"), draft({ deal_outcome: "agreed" }))).toBeNull();
  });

  it("records a decline, unless the creator clearly accepted", () => {
    expect(settle("No thanks, I'll pass", "declined")).toEqual({ status: "declined", feeGBP: 400 });
    expect(settle("Yes, deal", "declined")).toBeNull();
  });

  it("reads the end of a call transcript, not a polite goodbye earlier", () => {
    const call = (lines: string): ThreadMessage[] => [{ role: "call", body: lines }];
    const onCall = (lines: string) => settleDealOutcome(offered, call(lines), draft({ deal_outcome: "agreed" }));
    expect(onCall("You: We can offer £400.\nCreator: Yes, that works.\nYou: Great.\nCreator: Bye.")).toEqual({ status: "agreed", feeGBP: 400 });
    expect(onCall("You: We can offer £400.\nCreator: Okay. Bye.")).toBeNull();
  });
});

describe("the summary a model writes", () => {
  it("can't keep a figure in its notes", () => {
    const clean = cleanSummary({ notes: ["Prefers email", "Was promised £800", "Paid 15% commission", "Posts at weekends"], creator_claims: [], open_questions: [] });
    expect(clean.notes).toEqual(["Prefers email", "Posts at weekends"]);
  });

  it("words every claim as a claim", () => {
    const clean = cleanSummary({ notes: [], creator_claims: ["We agreed £800", "Says Gymshark pays £600"], open_questions: [] });
    expect(clean.creator_claims).toEqual(["Says: We agreed £800", "Says Gymshark pays £600"]);
  });

  it("stays short", () => {
    expect(cleanSummary({ notes: Array(20).fill("Likes email"), creator_claims: [], open_questions: [] }).notes).toHaveLength(6);
  });
});

describe("a deal with no results yet", () => {
  it("doesn't back up a claim about its sales", () => {
    const context: ConversationContext = { ...dan, history: [{ campaign: "Autumn Recipes", date: "2026-09-02", feeGBP: 450, commissionPct: null, posts: 2, sales: null, status: "agreed" }] };
    const draft: AgentDraft = { reply: "Your last campaign drove 22 sales!", action: "reply", offer_fee_gbp: null, offer_commission_pct: null, offer_posts: null, call_slot_ids: [], escalation_reason: null };
    expect(runCodeRules({ context, thread: [], draft }).violations.map((v) => v.rule)).toContain("FABRICATED_HISTORY");
  });
});
