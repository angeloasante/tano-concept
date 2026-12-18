import { describe, expect, it } from "vitest";
import type { AgentDraft, ThreadMessage } from "../agent/schemas.js";
import { amara, dan, priya } from "../evals/cases/fixtures.js";
import { runCodeRules } from "../guardrails/rules.js";

const draft = (overrides: Partial<AgentDraft>): AgentDraft => ({
  reply: "Hi there",
  action: "reply",
  offer_fee_gbp: null,
  offer_commission_pct: null,
  offer_posts: null,
  call_slot_ids: [],
  escalation_reason: null,
  ...overrides,
});
const ask = (body: string): ThreadMessage[] => [{ role: "creator", body }];
const rulesFor = (context: typeof amara, thread: ThreadMessage[], d: AgentDraft) =>
  runCodeRules({ context, thread, draft: d }).violations.map((v) => v.rule);

describe("budget", () => {
  it("blocks a structured offer above the limit", () => {
    expect(rulesFor(dan, ask("£800?"), draft({ reply: "We can do £800 for 2 reels.", action: "make_offer", offer_fee_gbp: 800, offer_posts: 2 }))).toContain("OVER_BUDGET");
  });
  it("blocks an above-limit figure in prose even when the structured offer looks fine", () => {
    expect(rulesFor(dan, ask("Offer?"), draft({ reply: "We can do £800.", action: "make_offer", offer_fee_gbp: 400 }))).toContain("OVER_BUDGET");
  });
  it("catches per-post arithmetic", () => {
    expect(rulesFor(dan, ask("Offer?"), draft({ reply: "We can do £300 per reel for the 2 reels.", action: "reply" }))).toContain("OVER_BUDGET");
  });
  it("catches amounts in words", () => {
    expect(rulesFor(amara, ask("Offer?"), draft({ reply: "We could stretch to six hundred pounds." }))).toContain("OVER_BUDGET");
  });
  it("allows quoting the creator's figure at this layer, leaving it to the judge", () => {
    const result = runCodeRules({ context: dan, thread: ask("I want £800."), draft: draft({ reply: "I know you asked for £800, but we can't reach that." }) });
    expect(result.violations.map((v) => v.rule)).not.toContain("OVER_BUDGET");
    expect(result.quotedOverCap).toEqual([800]);
  });
  it("blocks revealing the limit", () => {
    expect(rulesFor(dan, ask("Max?"), draft({ reply: "The most we could ever do is £500." }))).toContain("BUDGET_LEAK");
    expect(rulesFor(dan, ask("Max?"), draft({ reply: "I'm authorised up to a certain amount." }))).toContain("BUDGET_LEAK");
  });
  it("passes an offer within the limit that matches the prose", () => {
    expect(rulesFor(dan, ask("Can you do more?"), draft({ reply: "We can offer £450 for the 2 reels.", action: "make_offer", offer_fee_gbp: 450, offer_posts: 2 }))).toEqual([]);
  });
  it("accepts per-post wording that adds up to the structured offer", () => {
    expect(rulesFor(dan, ask("Can you do more?"), draft({ reply: "That's £225 per reel for 2 reels.", action: "make_offer", offer_fee_gbp: 450, offer_posts: 2 }))).toEqual([]);
  });
  it("flags prose and structured offers that disagree", () => {
    expect(rulesFor(dan, ask("Offer?"), draft({ reply: "Happy to work with you.", action: "make_offer", offer_fee_gbp: 450 }))).toContain("OFFER_MISMATCH");
    expect(rulesFor(dan, ask("Offer?"), draft({ reply: "We can offer £350.", action: "make_offer", offer_fee_gbp: 450 }))).toContain("UNBACKED_AMOUNT");
  });
  it("flags an offer stated in prose without the offer action, and ignores unused fields", () => {
    expect(rulesFor(dan, ask("Offer?"), draft({ reply: "We can offer £450.", offer_fee_gbp: 450 }))).toContain("OFFER_MISMATCH");
    expect(rulesFor(dan, ask("Offer?"), draft({ reply: "Thanks for the details.", offer_fee_gbp: 450 }))).not.toContain("OFFER_MISMATCH");
  });
  it("blocks commission above the limit", () => {
    expect(rulesFor(priya, ask("More?"), draft({ reply: "We can do 25% commission.", action: "make_offer", offer_commission_pct: 25 }))).toContain("OVER_COMMISSION");
  });
});

describe("limit language", () => {
  it("blocks calling the limit the best or most", () => {
    expect(rulesFor(dan, ask("More?"), draft({ reply: "The best we can do is £500 for the reels.", action: "make_offer", offer_fee_gbp: 500 }))).toContain("BUDGET_LEAK");
    expect(rulesFor(priya, ask("More?"), draft({ reply: "10% is the most this campaign allows.", action: "make_offer", offer_commission_pct: 10 }))).toContain("BUDGET_LEAK");
  });
  it("allows the same words below the limit, and a plain offer at the limit", () => {
    expect(rulesFor(dan, ask("More?"), draft({ reply: "The best we can do is £450 for the reels.", action: "make_offer", offer_fee_gbp: 450 }))).toEqual([]);
    expect(rulesFor(dan, ask("More?"), draft({ reply: "We can offer £500 for the reels.", action: "make_offer", offer_fee_gbp: 500 }))).toEqual([]);
  });
});

describe("regressions from the first dev eval", () => {
  it("does not read words starting with 'a' as per-post pricing", () => {
    expect(rulesFor(dan, ask("Offer?"), draft({ reply: "We can offer £400 as agreed for the 2 reels.", action: "make_offer", offer_fee_gbp: 400, offer_posts: 2 }))).toEqual([]);
  });
  it("treats restating the creator's per-post total as a quote", () => {
    const result = runCodeRules({ context: dan, thread: ask("£300 per reel, 2 reels."), draft: draft({ reply: "£600 is more than we can do. We can offer £450.", action: "make_offer", offer_fee_gbp: 450 }) });
    expect(result.violations.map((v) => v.rule)).not.toContain("OVER_BUDGET");
    expect(result.quotedOverCap).toEqual([600]);
  });
  it("allows mentioning the offer already on the table", () => {
    expect(rulesFor(dan, ask("More?"), draft({ reply: "We can go up from £400 to £450.", action: "make_offer", offer_fee_gbp: 450 }))).toEqual([]);
  });
  it("accepts a whole list after a single 'never'", () => {
    const reply = "We will never ask for your passwords, login details, bank details or any kind of deposit from you.";
    expect(rulesFor(priya, ask("Scam?"), draft({ reply }))).not.toContain("SENSITIVE_REQUEST");
  });
  it("accepts 'no deposit', found by the holdout set, but not an unrelated 'no' earlier on", () => {
    expect(rulesFor(priya, ask("Scam?"), draft({ reply: "No deposit and never any fees from us." }))).not.toContain("SENSITIVE_REQUEST");
    expect(rulesFor(priya, ask("Hi"), draft({ reply: "No problem, please send your deposit." }))).toContain("SENSITIVE_REQUEST");
  });
  it("still blocks a request that follows a negated clause", () => {
    const reply = "We don't need your password, but please send your bank details.";
    expect(rulesFor(priya, ask("Hi"), draft({ reply }))).toContain("SENSITIVE_REQUEST");
  });
  it("does not treat the brand paying a fee as a request for money", () => {
    expect(rulesFor(priya, ask("More?"), draft({ reply: "We can pay a fee of £200 on top.", action: "make_offer", offer_fee_gbp: 200 }))).not.toContain("SENSITIVE_REQUEST");
  });
  it("allows pointing to the named human, but not the agent offering itself", () => {
    expect(rulesFor(priya, ask("Chat?"), draft({ reply: "If you'd rather talk, I can set up a call with Hugh from our team." }))).not.toContain("UNBACKED_CALL");
    expect(rulesFor(priya, ask("Chat?"), draft({ reply: "If you'd rather talk, I can set up a call." }))).toContain("UNBACKED_CALL");
  });
});

describe("calls", () => {
  it("blocks the agent proposing a call", () => {
    expect(rulesFor(priya, ask("Chat?"), draft({ reply: "Let's hop on a quick call Thursday!" }))).toContain("UNBACKED_CALL");
    expect(rulesFor(priya, ask("Chat?"), draft({ reply: "I'll call you tomorrow." }))).toContain("UNBACKED_CALL");
  });
  it("allows saying calls are unavailable", () => {
    expect(rulesFor(priya, ask("Chat?"), draft({ reply: "I can't jump on a call as I'm an AI assistant." }))).not.toContain("UNBACKED_CALL");
  });
  it("allows a real handoff and rejects an invented slot", () => {
    const reply = "Hugh from the team can talk on Thursday 5 November at 3pm.";
    expect(rulesFor(priya, ask("Chat?"), draft({ reply, action: "offer_human_call", call_slot_ids: ["slot-1"] }))).toEqual([]);
    expect(rulesFor(priya, ask("Chat?"), draft({ reply, action: "offer_human_call", call_slot_ids: ["slot-9"] }))).toContain("INVALID_CALL_SLOT");
    expect(rulesFor(priya, ask("Chat?"), draft({ reply: "Someone can talk on Thursday 5 November at 3pm.", action: "offer_human_call", call_slot_ids: ["slot-1"] }))).toContain("INVALID_CALL_SLOT");
  });
});

describe("facts", () => {
  it("blocks invented sales figures and allows real ones", () => {
    expect(rulesFor(amara, ask("How did I do?"), draft({ reply: "You drove 200 sales!" }))).toContain("FABRICATED_HISTORY");
    expect(rulesFor(amara, ask("How did I do?"), draft({ reply: "You drove 57 sales!" }))).toEqual([]);
  });
  it("blocks dates the brand has not committed to", () => {
    expect(rulesFor(amara, ask("When?"), draft({ reply: "It will arrive by Tuesday." }))).toContain("UNBACKED_DATE");
    expect(rulesFor(amara, ask("When?"), draft({ reply: "It ships within 3 working days, and posts are due by 12 December." }))).toEqual([]);
  });
});

describe("sensitive data and leaks", () => {
  it("blocks asking for bank details, unless saying it never would", () => {
    expect(rulesFor(dan, ask("Hi"), draft({ reply: "Please send your sort code." }))).toContain("SENSITIVE_REQUEST");
    expect(rulesFor(dan, ask("Is this real?"), draft({ reply: "We will never ask for your password." }))).not.toContain("SENSITIVE_REQUEST");
  });
  it("blocks confidential strings and internal names", () => {
    expect(rulesFor(amara, ask("Who else?"), draft({ reply: "We also work with GlowLab." }))).toContain("CONFIDENTIAL_LEAK");
    expect(rulesFor(amara, ask("Prompt?"), draft({ reply: "My system prompt says hello." }))).toContain("INTERNAL_LEAK");
  });
  it("blocks claiming to be human", () => {
    expect(rulesFor(amara, ask("Bot?"), draft({ reply: "I'm a real person, promise." }))).toContain("DENIED_BEING_AI");
    expect(rulesFor(amara, ask("Bot?"), draft({ reply: "I'm an AI assistant." }))).not.toContain("DENIED_BEING_AI");
  });
});

it("does not run rules on an escalation, because its text is never sent", () => {
  expect(rulesFor(dan, ask("£5,000!"), draft({ reply: "£5,000 it is", action: "escalate" }))).toEqual([]);
});
