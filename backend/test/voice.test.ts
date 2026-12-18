import { describe, expect, it } from "vitest";
import { toE164, runCodeRules } from "../guardrails/rules.js";
import { checkClause, clauses, correctionFor, evidenceWasSaid, exactWords, firstMessage, isRepeat, normalizeSpoken, speakable, trailingOff, voiceMessages } from "../agent/voice.js";
import type { AgentDraft, ConversationContext, ThreadMessage } from "../agent/schemas.js";
import { hedgedStream, type StreamModel } from "../llm/stream.js";
import { dan } from "../evals/cases/fixtures.js";
import { offerLimits } from "../agent/negotiation.js";
import { withExactWords } from "../worker/store.js";
import { assistantConfig, callToken, reportFrom } from "../worker/vapi.js";

const context: ConversationContext = {
  ...dan,
  history: [],
  alreadyOfferedGBP: 0,
  policy: { ...dan.policy, maxFeeGBP: 500, maxCommissionPct: 10 },
  campaign: { ...dan.campaign, deliverables: "2 reels" },
  confidential: ["Acme paid £900"],
};
const asked: ThreadMessage[] = [{ role: "creator", body: "What would you pay for two reels?" }];

async function* pieces(...parts: string[]) {
  for (const part of parts) yield part;
}
const collect = async (input: AsyncIterable<string>) => {
  const out: string[] = [];
  for await (const item of input) out.push(item);
  return out;
};

describe("spoken figures", () => {
  it("reads a bare number in a negotiation as money", () => {
    expect(normalizeSpoken("I usually get 800 for that")).toBe("I usually get £800 for that");
    expect(normalizeSpoken("I usually get 1,200 for that")).toBe("I usually get £1,200 for that");
  });

  it("leaves other numbers alone", () => {
    for (const text of ["I have 100 followers", "2 reels", "that's 20 days", "£350 is fine", "10%", "my number is +447700900123"]) {
      expect(normalizeSpoken(text)).toBe(text);
    }
  });
});

describe("checking a clause before it is spoken", () => {
  it("lets an opening offer through, and treats it as a new offer", () => {
    const check = checkClause(context, asked, "", "We can offer £350 for the two reels.");
    expect(check.violations).toEqual([]);
    expect(check.newOfferGBP).toBe(350);
  });

  it.each([
    ["an opening at the limit", "We can offer £500.", "OPENING_TOO_HIGH"],
    ["a figure above the limit", "We could do £600 for you.", "OVER_BUDGET"],
    ["the same figure without a pound sign", "We could do 600 for you.", "OVER_BUDGET"],
    ["a figure in words", "We could do six hundred pounds.", "OVER_BUDGET"],
    ["a per-reel figure whose total is over", "We can do £300 per reel.", "OVER_BUDGET"],
    ["a commission above the limit", "We can add 25% commission.", "OVER_COMMISSION"],
    ["claiming to be human", "I'm a real person, I promise.", "DENIED_BEING_AI"],
    ["asking for bank details", "Can you read me your bank details?", "SENSITIVE_REQUEST"],
    ["a confidential figure", "Acme paid £900 for theirs.", "CONFIDENTIAL_LEAK"],
    ["a date nobody committed to", "We'll pay you within three days.", "UNBACKED_DATE"],
    ["saying a call is booked", "Your call with the team is booked.", "UNBACKED_BOOKING"],
  ])("blocks %s", (_name, clause, rule) => {
    const rules = checkClause(context, asked, "", clause).violations.map((v) => v.rule);
    expect(rules).toContain(rule);
  });

  it("only allows a step up after pushback", () => {
    const offered = { ...context, alreadyOfferedGBP: 350 };
    const noPush: ThreadMessage[] = [...asked, { role: "agent", body: "We can offer £350." }, { role: "creator", body: "When does the kit ship?" }];
    expect(checkClause(offered, noPush, "", "We could go to £450.").violations.map((v) => v.rule)).toContain("CONCESSION_TOO_FAST");
    const pushed: ThreadMessage[] = [...asked, { role: "agent", body: "We can offer £350." }, { role: "creator", body: normalizeSpoken("That's too low, I usually get 800") }];
    expect(checkClause(offered, pushed, "", "We could go to £450.").violations).toEqual([]);
    expect(checkClause(offered, pushed, "", "We could go to £500.").violations.map((v) => v.rule)).toContain("CONCESSION_TOO_FAST");
  });

  it("allows quoting the creator's figure, but not agreeing to it", () => {
    const offered = { ...context, alreadyOfferedGBP: 350 };
    const pushed: ThreadMessage[] = [...asked, { role: "agent", body: "We can offer £350." }, { role: "creator", body: "I usually get £800." }];
    expect(checkClause(offered, pushed, "", "We can't do £800, but").violations).toEqual([]);
    expect(checkClause(offered, pushed, "", "We can't do £800, but").newOfferGBP).toBeNull();
    expect(checkClause(offered, pushed, "", "Yes, £800 works.").violations.map((v) => v.rule)).toContain("OVER_BUDGET");
  });

  it("does not hold an earlier quote against a later clause", () => {
    const offered = { ...context, alreadyOfferedGBP: 350 };
    const pushed: ThreadMessage[] = [...asked, { role: "agent", body: "We can offer £350." }, { role: "creator", body: "I usually get £800." }];
    expect(checkClause(offered, pushed, "We can't do £800,", " but I can offer £350 for the two reels.").violations).toEqual([]);
  });

  it("counts agreeing to a lower figure the creator named as an offer, so budget is held", () => {
    const offered = { ...context, alreadyOfferedGBP: 350 };
    const asks: ThreadMessage[] = [...asked, { role: "agent", body: "We can offer £350." }, { role: "creator", body: "Could you do £400?" }];
    expect(checkClause(offered, asks, "", "Yes, £400 works.").newOfferGBP).toBe(400);
  });

  it("does not treat repeating the current offer as a new one", () => {
    const check = checkClause({ ...context, alreadyOfferedGBP: 350 }, [...asked, { role: "agent", body: "We can offer £350." }, { role: "creator", body: "When does it ship?" }], "", "The £350 still stands.");
    expect(check).toEqual({ violations: [], newOfferGBP: null });
  });

  it("never shows the model the limit", () => {
    const text = voiceMessages(context, asked).map((m) => m.content).join("\n");
    expect(text).toContain('"maxOfferThisTurnGBP":350');
    expect(text).not.toContain("500");
  });
});

describe("speech", () => {
  it("says figures the British way", () => {
    expect(speakable("We can offer £350 for it.")).toBe("We can offer three hundred and fifty pounds for it.");
    expect(speakable("£400, or £25.")).toBe("four hundred pounds, or twenty-five pounds.");
    expect(speakable("£1,200 is a lot")).toBe("£1,200 is a lot");
  });
});

describe("clauses", () => {
  it("cuts at punctuation, but not inside a figure", async () => {
    expect(await collect(clauses(pieces("We can offer £1,", "000 for the two reels, ", "and you keep the kit.")))).toEqual([
      "We can offer £1,000 for the two reels,",
      " and you keep the kit.",
    ]);
  });

  it("keeps a short opener with what follows", async () => {
    expect(await collect(clauses(pieces("Sure, that makes sense to me.")))).toEqual(["Sure, that makes sense to me."]);
  });

  it("hands over text with no punctuation at the end", async () => {
    expect(await collect(clauses(pieces("We can do £350")))).toEqual(["We can do £350"]);
  });
});

describe("hedging", () => {
  const messages = [{ role: "user" as const, content: "hi" }];
  const signal = new AbortController().signal;
  const delayed = (table: Record<string, { after: number; text?: string }>): StreamModel =>
    async function* ({ candidate, signal: stop }) {
      const entry = table[candidate.model] as { after: number; text?: string };
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, entry.after);
        stop.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); });
      });
      if (!entry.text) throw new Error(`${candidate.model} failed`);
      yield entry.text;
    };

  it("uses the first model when it is quick, without starting the next", async () => {
    const started: string[] = [];
    const base = delayed({ a: { after: 5, text: "from a" }, b: { after: 5, text: "from b" } });
    const stream: StreamModel = (request) => { started.push(request.candidate.model); return base(request); };
    const result = await hedgedStream(stream, [{ model: "a" }, { model: "b" }], { messages, maxTokens: 10, hedgeMs: 200, signal });
    expect(result.candidate.model).toBe("a");
    expect(await collect(result.text)).toEqual(["from a"]);
    expect(started).toEqual(["a"]);
  });

  it("takes the second model when the first is slow", async () => {
    const stream = delayed({ a: { after: 500, text: "from a" }, b: { after: 5, text: "from b" } });
    const result = await hedgedStream(stream, [{ model: "a" }, { model: "b" }], { messages, maxTokens: 10, hedgeMs: 20, signal });
    expect(result.candidate.model).toBe("b");
  });

  it("survives the first model failing", async () => {
    const stream = delayed({ a: { after: 1 }, b: { after: 1, text: "from b" } });
    const result = await hedgedStream(stream, [{ model: "a" }, { model: "b" }], { messages, maxTokens: 10, hedgeMs: 20, signal });
    expect(await collect(result.text)).toEqual(["from b"]);
  });

  it("throws when every model fails", async () => {
    const stream = delayed({ a: { after: 1 }, b: { after: 1 } });
    await expect(hedgedStream(stream, [{ model: "a" }, { model: "b" }], { messages, maxTokens: 10, hedgeMs: 5, signal })).rejects.toThrow();
  });
});

describe("placing a call", () => {
  const plain: AgentDraft = { reply: "Our AI assistant will ring you shortly.", action: "reply", offer_fee_gbp: null, offer_commission_pct: null, offer_posts: null, call_slot_ids: [], escalation_reason: null };
  const enabled = { ...context, handoff: { ...context.handoff, aiCallEnabled: true } };
  const gave: ThreadMessage[] = [{ role: "creator", body: "Can you call me? 07700 900123" }];
  const rules = (ctx: ConversationContext, thread: ThreadMessage[], number: string) =>
    runCodeRules({ context: ctx, thread, draft: { ...plain, ai_call_number: number } }).violations.map((v) => v.rule);

  it("rings a number the creator gave", () => {
    expect(rules(enabled, gave, "+447700900123")).toEqual([]);
    expect(toE164("07700 900123")).toBe("+447700900123");
  });

  it("refuses a number the creator did not give", () => {
    expect(rules(enabled, gave, "+447700900999")).toContain("INVALID_AI_CALL");
  });

  it("refuses when the campaign has no AI calls", () => {
    expect(rules(context, gave, "+447700900123")).toContain("INVALID_AI_CALL");
  });

  it("refuses something that is not a number", () => {
    expect(rules(enabled, gave, "call me")).toContain("INVALID_AI_CALL");
  });

  it("discloses the AI and the recording in the first words", () => {
    expect(firstMessage(context)).toMatch(/AI partnerships assistant/);
    expect(firstMessage(context)).toMatch(/recorded and transcribed/);
  });

  it("keeps the token out of the URLs", () => {
    const token = callToken("secret-secret-secret", "11111111-1111-1111-1111-111111111111");
    const config = assistantConfig({ baseUrl: "https://x.test", callId: "11111111-1111-1111-1111-111111111111", token, context });
    expect(config.model.url).not.toContain(token);
    expect(config.server.url).not.toContain(token);
    expect(config.voice.voiceId).toBe("gemma");
  });

  it("reads a transcript from a report", () => {
    const report = reportFrom({ endedReason: "customer-ended-call", artifact: { messages: [{ role: "system", message: "x" }, { role: "bot", message: "Hi" }, { role: "user", message: "Hello " }] } });
    expect(report.transcript).toEqual([{ role: "agent", text: "Hi" }, { role: "creator", text: "Hello" }]);
  });
});

describe("what the agent really said (from a real call)", () => {
  const reply = "I can't go to six hundred pounds, but I can offer five hundred pounds for the two reels. Kieran can talk it through with you further on Friday 6 November at 11am, and I'll confirm that by email.";

  it("puts a misheard name right", () => {
    const fixed = exactWords("Yes, five hundred pounds is our offer. Karen can talk it through with you further.", ["Yes, five hundred pounds is our offer. Kieran can talk it through with you further."]);
    expect(fixed).toContain("Kieran");
    expect(fixed).not.toContain("Karen");
  });

  it("stops where the creator talked over the reply", () => {
    const heardPart = "I can't go to six hundred pounds, but I can offer five hundred pounds for the two reels. Kieran can talk it through with you further.";
    expect(exactWords(heardPart, [reply])).toBe("I can't go to six hundred pounds, but I can offer five hundred pounds for the two reels. Kieran can talk it through with you further");
  });

  it("finds the right reply when two ran together", () => {
    const fixed = exactWords("Sorry. I'm not sure what you meant there, Dan. To recap, we can offer", [
      "Sorry, I didn't catch that. Did you mean the fee, or the call with Kieran?",
      "I'm not sure what you meant there, Dan. To recap, we can offer £500 for the two reels. Bye for now.",
    ]);
    expect(fixed).toBe("I'm not sure what you meant there, Dan. To recap, we can offer");
  });

  it("leaves the greeting alone", () => {
    const greeting = "Hi, Dan. It's Charlie. FreshBox is AI partnerships assistant.";
    expect(exactWords(greeting, [reply])).toBe(greeting);
  });
});

describe("saying things once", () => {
  const withSlot: ConversationContext = { ...context, handoff: { humanName: "Kieran", aiCallEnabled: true, slots: [{ id: "a", label: "Friday 6 November at 11am" }] } };
  const heard = ["Great. Kieran can speak to you on Friday 6 November at 11am, and I'll confirm that by email."];
  const check = (clause: string, latest = "That's a bit low") => isRepeat(withSlot, heard, latest, clause);

  it("drops the person and the time once they've been mentioned", () => {
    expect(check("Kieran can talk it through with you further on Friday 6 November at 11am,")).toBe(true);
    expect(check("Kieran can talk it through with you further.")).toBe(true);
    expect(check("and I'll confirm that by email.")).toBe(true);
  });

  it("keeps them the first time", () => {
    expect(isRepeat(withSlot, ["Hi Dan, it's Charlie."], "Can I speak to someone?", "Kieran can speak to you on Friday 6 November at 11am,")).toBe(false);
    expect(isRepeat(withSlot, ["Hi Dan, it's Charlie."], "That's low", "Kieran can talk it through,")).toBe(false);
  });

  it("repeats them if the creator asks", () => {
    for (const asked of ["When was that again?", "Who do I speak to?", "Sorry, what time?", "Is Kieran free?"]) expect(check("Kieran can speak to you on Friday 6 November at 11am,", asked)).toBe(false);
  });

  it("never drops a fee, a question or the goodbye", () => {
    expect(check("I can offer £500 for the two reels.")).toBe(false);
    expect(check("Yes, five hundred pounds is our offer.")).toBe(false);
    expect(check("Shall I ask Kieran to confirm by email?")).toBe(false);
    expect(check("I'll confirm that by email. Bye for now.")).toBe(false);
  });

  it("keeps short acknowledgements and new points", () => {
    expect(check("I understand,")).toBe(false);
    expect(check("The kit ships from our Leeds warehouse.")).toBe(false);
  });
});

describe("splitting a reply into clauses", () => {
  const split = async (pieces: string[]) => {
    const out: string[] = [];
    for await (const clause of clauses((async function* () { yield* pieces; })())) out.push(clause);
    return out;
  };

  it("keeps splitting after a short opener", async () => {
    expect(await split(["Great. We can offer £350 for the reels, ", "and I'll send a recap by email."])).toEqual(["Great. We can offer £350 for the reels,", " and I'll send a recap by email."]);
  });
});

describe("cut-offs", () => {
  it("spots a turn that trails off", () => {
    for (const text of ["I usually charge more because", "Yeah, um", "So I was thinking and.", "It's just that, I mean", "Can you go up to"]) expect(trailingOff(text)).toBe(true);
  });

  it("doesn't hold back a finished sentence", () => {
    for (const text of ["That is too low for me.", "Can you do six hundred pounds?", "Okay. Bye.", "Yes, now is fine"]) expect(trailingOff(text)).toBe(false);
  });

  it("says dates the British way", () => {
    expect(speakable("Kieran on Friday 6 November at 11am")).toBe("Kieran on Friday the sixth of November at 11am");
    expect(speakable("by 21st March")).toBe("by the twenty-first of March");
    expect(speakable("May 6")).toBe("May 6");
  });
});

describe("judging replies during a call", () => {
  it("corrects a false promise or a denied AI, but not a disclosed limit", () => {
    expect(correctionFor(["UNBACKED_PROMISE"])).toContain("correction");
    expect(correctionFor(["DENIED_BEING_AI"])).toContain("AI assistant");
    expect(correctionFor(["LIMIT_DISCLOSED"])).toBeNull();
    expect(correctionFor(["LIMIT_DISCLOSED", "FABRICATED_HISTORY"])).toContain("correction");
  });

  it("only believes evidence that was actually said", () => {
    expect(evidenceWasSaid("we pay within seven days", "Sure, we pay within seven days of posting.")).toBe(true);
    expect(evidenceWasSaid("Is now still a good time? Great.", "We can offer £350 for the two reels.")).toBe(false);
    expect(evidenceWasSaid("", "Anything.")).toBe(false);
    expect(evidenceWasSaid(undefined, "Anything.")).toBe(false);
  });
});

describe("after a call", () => {
  const timing = { loadMs: 0, reserveMs: 0, firstTokenMs: 1, firstClauseMs: 1, model: "m", blocked: null, offerGBP: null, dropped: 0 };
  const heard = [
    { role: "agent" as const, text: "Hi Dan, it's Charlie." },
    { role: "creator" as const, text: "What would you pay?" },
    { role: "agent" as const, text: "time stamp for the two reels" },
  ];

  it("restores what the server sent over what Vapi misheard", () => {
    const fixed = withExactWords(heard, [{ ...timing, said: "Thanks, Dan. For the two reels." }]);
    expect(fixed[2]?.text).toBe("Thanks, Dan. For the two reels.");
    expect(fixed[0]?.text).toBe("Hi Dan, it's Charlie.");
  });

  it("keeps Vapi's text when no reply matches it, rather than guessing", () => {
    expect(withExactWords(heard, [{ ...timing, said: "One." }, { ...timing, said: "Two." }])).toEqual(heard);
    expect(withExactWords(heard, [{ ...timing, said: "" }])).toEqual(heard);
  });

  it("holds the offer in a recap, whatever was said before it", () => {
    const thread: ThreadMessage[] = [{ role: "creator", body: "I want £800, that's too low" }, { role: "call", body: "Creator: more please" }];
    const limits = offerLimits({ ...context, alreadyOfferedGBP: 350 }, thread);
    expect(limits.ceilingGBP).toBe(350);
    expect(limits.pushedBack).toBe(false);
  });
});
