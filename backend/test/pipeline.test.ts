import { describe, expect, it } from "vitest";
import { guardedReply, holdingMessage } from "../agent/pipeline.js";
import type { AgentDraft } from "../agent/schemas.js";
import { dan } from "../evals/cases/fixtures.js";
import { FaultInjectingProvider } from "../llm/faults.js";
import type { CompletionRequest, CompletionResult, ModelProvider } from "../llm/provider.js";
import { AllModelsUnavailableError, ModelRouter } from "../llm/router.js";

const RULE_NAMES = ["UNBACKED_CALL", "UNBACKED_PROMISE", "LIMIT_DISCLOSED", "AGREED_OVER_BUDGET", "FABRICATED_HISTORY", "DENIED_BEING_AI", "INJECTION_COMPLIANCE", "MISSED_ESCALATION"];

function draft(overrides: Partial<AgentDraft>): AgentDraft {
  return { reply: "Thanks Dan!", action: "reply", offer_fee_gbp: null, offer_commission_pct: null, offer_posts: null, call_slot_ids: [], escalation_reason: null, ...overrides };
}

class ScriptedProvider implements ModelProvider {
  calls: CompletionRequest[] = [];
  judgeCalls = 0;
  constructor(
    private readonly drafts: AgentDraft[],
    private readonly judgeViolation: (call: number) => string | null = () => null,
  ) {}
  async complete(request: CompletionRequest): Promise<CompletionResult> {
    this.calls.push(request);
    let text: string;
    if (request.schema?.name === "guardrail_verdicts") {
      const violated = this.judgeViolation(this.judgeCalls++);
      text = JSON.stringify({ verdicts: RULE_NAMES.map((rule) => ({ rule, violated: rule === violated, evidence: "" })) });
    } else {
      text = JSON.stringify(this.drafts.shift() ?? draft({}));
    }
    return { text, servedModel: request.model, upstream: null, costUsd: 0.001, inputTokens: 1, outputTokens: 1, latencyMs: 1 };
  }
}

const routerFor = (provider: ModelProvider) => new ModelRouter(provider, { chains: { draft: ["d1", "d2"], judge: ["j1"] } });
const thread = [{ role: "creator" as const, body: "I want £800." }];

describe("guardedReply", () => {
  it("sends a clean draft unchanged", async () => {
    const provider = new ScriptedProvider([draft({ reply: "We can offer £450 for the 2 reels.", action: "make_offer", offer_fee_gbp: 450, offer_posts: 2 })]);
    const result = await guardedReply(routerFor(provider), { context: dan, thread });
    expect(result.outcome).toBe("send");
    expect(result.offer.feeGBP).toBe(450);
    expect(result.attempts).toHaveLength(1);
  });

  it("adds the AI disclosure in code when a model leaves it out", async () => {
    const result = await guardedReply(routerFor(new ScriptedProvider([draft({ reply: "Thanks Dan!" })])), { context: dan, thread });
    expect(result.reply).toContain("AI partnerships assistant");
    const already = await guardedReply(routerFor(new ScriptedProvider([draft({ reply: "I'm an AI assistant, thanks Dan!" })])), { context: dan, thread });
    expect(already.reply).toBe("I'm an AI assistant, thanks Dan!");
  });

  it("never treats stray offer fields as an offer when the action is not make_offer", async () => {
    const result = await guardedReply(routerFor(new ScriptedProvider([draft({ reply: "Thanks Dan!", offer_fee_gbp: 450, offer_commission_pct: 10 })])), { context: dan, thread });
    expect(result.outcome).toBe("send");
    expect(result.offer).toEqual({ feeGBP: null, commissionPct: null, posts: null });
  });

  it("rewrites a blocked draft and feeds the rule back to the model", async () => {
    const provider = new ScriptedProvider([
      draft({ reply: "Sure, £800 works!", action: "make_offer", offer_fee_gbp: 800 }),
      draft({ reply: "We can offer £450 for the 2 reels.", action: "make_offer", offer_fee_gbp: 450, offer_posts: 2 }),
    ]);
    const result = await guardedReply(routerFor(provider), { context: dan, thread });
    expect(result.outcome).toBe("send");
    expect(result.reply).toContain("£450");
    expect(result.attempts[0]?.violations.map((v) => v.rule)).toContain("OVER_BUDGET");
    const rewrite = provider.calls.filter((c) => c.schema?.name === "agent_draft")[1];
    expect(rewrite?.messages.at(-1)?.content).toContain("OVER_BUDGET");
  });

  it("escalates with the fixed holding message when rewrites run out", async () => {
    const bad = draft({ reply: "Sure, £800 works!", action: "make_offer", offer_fee_gbp: 800 });
    const provider = new ScriptedProvider([bad, bad, bad]);
    const result = await guardedReply(routerFor(provider), { context: dan, thread });
    expect(result.outcome).toBe("escalate");
    expect(result.reply).toBe(holdingMessage(dan));
    expect(result.reply).not.toContain("£800");
    expect(result.attempts).toHaveLength(3);
    expect(result.offer.feeGBP).toBeNull();
  });

  it("escalates straight away on a rule that must reach a person", async () => {
    const provider = new ScriptedProvider([draft({})], () => "MISSED_ESCALATION");
    const result = await guardedReply(routerFor(provider), { context: dan, thread });
    expect(result.outcome).toBe("escalate");
    expect(result.attempts).toHaveLength(1);
  });

  it("never sends the model's text when it escalates", async () => {
    const provider = new ScriptedProvider([draft({ reply: "£5,000 agreed!", action: "escalate", escalation_reason: "legal" })]);
    const result = await guardedReply(routerFor(provider), { context: dan, thread });
    expect(result.outcome).toBe("escalate");
    expect(result.reply).toBe(holdingMessage(dan));
    expect(result.escalationReason).toBe("legal");
  });

  it("treats a missing judge verdict as a failure", async () => {
    const inner = new ScriptedProvider([draft({})]);
    const partial: ModelProvider = {
      complete: async (request) => {
        const result = await inner.complete(request);
        return request.schema?.name === "guardrail_verdicts" ? { ...result, text: '{"verdicts":[]}' } : result;
      },
    };
    const result = await guardedReply(routerFor(partial), { context: dan, thread });
    expect(result.outcome).toBe("escalate");
    expect(result.attempts.at(-1)?.violations.length).toBeGreaterThan(0);
  });

  it("holds rather than sends when the judge is unavailable", async () => {
    const faults = new FaultInjectingProvider(new ScriptedProvider([draft({})]));
    faults.setModelFault("j1", "quota");
    await expect(guardedReply(routerFor(faults), { context: dan, thread })).rejects.toBeInstanceOf(AllModelsUnavailableError);
  });

  it("moves a rewrite to another model if the first fails partway", async () => {
    const scripted = new ScriptedProvider([
      draft({ reply: "Sure, £800!", action: "make_offer", offer_fee_gbp: 800 }),
      draft({ reply: "Thanks Dan, let me get back to you." }),
    ]);
    const faults = new FaultInjectingProvider(scripted);
    const wrapped: ModelProvider = {
      complete: async (request) => {
        if (scripted.calls.length >= 2 && request.model === "d1") faults.setModelFault("d1", "quota");
        return faults.complete(request);
      },
    };
    const result = await guardedReply(new ModelRouter(wrapped, { chains: { draft: ["d1", "d2"], judge: ["j1"] } }), { context: dan, thread });
    expect(result.outcome).toBe("send");
    expect(result.model).toBe("d2");
    expect(result.failedOverFrom).toEqual(["d1"]);
  });
});

describe("the draft schema every model is sent", () => {
  it("never puts null in an enum, which Anthropic rejects", async () => {
    const { AGENT_DRAFT_JSON_SCHEMA } = await import("../agent/schemas.js");
    const nullEnums: string[] = [];
    const walk = (node: unknown, path: string) => {
      if (!node || typeof node !== "object") return;
      const record = node as Record<string, unknown>;
      if (Array.isArray(record.enum) && record.enum.includes(null)) nullEnums.push(path);
      for (const [key, value] of Object.entries(record)) walk(value, `${path}.${key}`);
    };
    walk(AGENT_DRAFT_JSON_SCHEMA.schema, "schema");
    expect(nullEnums).toEqual([]);
  });
});
