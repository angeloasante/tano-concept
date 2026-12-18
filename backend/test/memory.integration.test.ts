import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import type { AgentDraft, ConversationContext } from "../agent/schemas.js";
import { migrate } from "../db/migrate.js";
import { createPool, type Db } from "../db/pool.js";
import { dan } from "../evals/cases/fixtures.js";
import type { CompletionRequest, CompletionResult, ModelProvider } from "../llm/provider.js";
import { ModelRouter } from "../llm/router.js";
import type { MailTransport, OutgoingMail } from "../worker/mail.js";
import { creatorCard, refreshNextSummary, withCreatorMemory } from "../worker/memory.js";
import { createCampaign, createConversation, loadConversation, receiveInbound } from "../worker/store.js";
import { ConversationWorker } from "../worker/worker.js";

try {
  process.loadEnvFile(".env");
} catch {
  // CI can supply the variables directly.
}
const url = process.env.DIRECT_URL;

const JUDGE_RULES = ["UNBACKED_CALL", "UNBACKED_PROMISE", "LIMIT_DISCLOSED", "AGREED_OVER_BUDGET", "FABRICATED_HISTORY", "DENIED_BEING_AI", "INJECTION_COMPLIANCE", "MISSED_ESCALATION"];
const KEY = "test-api-key-test-api-key";
const base: ConversationContext = { ...dan, history: [], alreadyOfferedGBP: 0, confidential: [], policy: { ...dan.policy, maxFeeGBP: 500 }, handoff: { humanName: "Kieran", slots: [], aiCallEnabled: false } };

let draft: AgentDraft;
let summary = { notes: [] as string[], creator_claims: [] as string[], open_questions: [] as string[] };
let lastDraftPrompt = "";
let lastJudgePrompt = "";
class StubProvider implements ModelProvider {
  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const name = request.schema?.name;
    if (name === "agent_draft") lastDraftPrompt = request.messages.map((m) => m.content).join("\n");
    if (name === "guardrail_verdicts") lastJudgePrompt = request.messages.map((m) => m.content).join("\n");
    const text = name === "guardrail_verdicts"
      ? JSON.stringify({ verdicts: JUDGE_RULES.map((rule) => ({ rule, violated: false, evidence: "" })) })
      : name === "creator_summary" ? JSON.stringify(summary) : JSON.stringify(draft);
    return { text, servedModel: request.model, upstream: null, costUsd: 0, inputTokens: 1, outputTokens: 1, latencyMs: 1 };
  }
}
class Mail implements MailTransport {
  async send(_mail: OutgoingMail) { return {}; }
  async wasDelivered() { return false; }
}
const plain = (over: Partial<AgentDraft>): AgentDraft => ({ reply: "Thanks Dan!", action: "reply", offer_fee_gbp: null, offer_commission_pct: null, offer_posts: null, call_slot_ids: [], escalation_reason: null, ...over });

describe.skipIf(!url)("creator memory", { timeout: 30_000 }, () => {
  const schema = `tano_memory_${randomBytes(4).toString("hex")}`;
  let db: Db;
  let router: ModelRouter;
  let worker: ConversationWorker;
  let app: ReturnType<typeof buildApp>;
  let inbound = 0;

  const say = async (conversationId: string, body: string, reply: Partial<AgentDraft>) => {
    draft = plain(reply);
    inbound += 1;
    await receiveInbound(db, { conversationId, externalId: `${conversationId}-${inbound}`, body });
    await worker.processNextInbound();
    while (await worker.sendNextOutbound());
  };
  const creatorId = async (conversationId: string) => (await db.query<{ creator_id: string }>("SELECT creator_id FROM conversations WHERE id = $1", [conversationId])).rows[0]?.creator_id as string;
  const campaign = (brand: string, name: string) => createCampaign(db, { brand, name, budgetGBP: 5000 });
  const talk = (campaignId: string, email: string, context: ConversationContext = base) => createConversation(db, { campaignId, creatorEmail: email, context: { ...context, campaign: { ...context.campaign } } });
  const agree = async (conversationId: string) => {
    await say(conversationId, "What's the fee?", { reply: "We can offer £350 for the reels.", action: "make_offer", offer_fee_gbp: 350, offer_posts: 2 });
    await say(conversationId, "Yes, that works for me", { reply: "Great, £350 it is.", deal_outcome: "agreed" });
  };
  const load = async (conversationId: string) => {
    const { rows } = await db.query<{ id: string }>("SELECT id FROM inbound_messages WHERE conversation_id = $1 ORDER BY received_at DESC LIMIT 1", [conversationId]);
    return loadConversation(db, conversationId, rows[0]?.id ?? "00000000-0000-0000-0000-000000000000");
  };

  beforeAll(async () => {
    db = createPool(url as string, schema, 4);
    await migrate(db, schema);
    router = new ModelRouter(new StubProvider(), { chains: { draft: ["stub"], judge: ["stub"] }, hosts: {} });
    worker = new ConversationWorker(db, router, new Mail());
    app = buildApp({ LOG_LEVEL: "silent" }, { db, router, apiKey: KEY });
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  });

  it("remembers a deal from one campaign in the next, and the prompt sees it", async () => {
    const first = await talk(await campaign("Bloom", "Mother's Day"), "amara@example.com");
    await agree(first);
    const second = await talk(await campaign("Bloom", "Summer"), "AMARA@example.com");
    expect(await creatorId(second)).toBe(await creatorId(first));
    const { context } = await load(second);
    expect(context.history).toMatchObject([{ campaign: "Mother's Day", status: "agreed", feeGBP: 350, posts: 2, sales: null }]);
    await say(second, "Same rate as last time?", { reply: "Thanks Amara, let me look." });
    expect(lastDraftPrompt).toContain("Mother's Day");
  });

  it("never shows one brand what another brand did with the same creator", async () => {
    const theirs = await talk(await campaign("Rival", "Secret"), "shared@example.com");
    await agree(theirs);
    const ours = await talk(await campaign("Ours", "Launch"), "shared@example.com");
    expect(await creatorId(ours)).not.toBe(await creatorId(theirs));
    await say(ours, "What did Rival pay me?", { reply: "I have no record of that." });
    expect(lastDraftPrompt).not.toContain("Secret");
    expect((await load(ours)).context.history).toEqual([]);
    expect((await creatorCard(db, await creatorId(ours)))?.deals).toEqual([]);
  });

  it("gives a new creator no history", async () => {
    const id = await talk(await campaign("Bloom", "Fresh"), "new@example.com");
    const { context } = await load(id);
    expect(context.history).toEqual([]);
    expect(context.record).toMatchObject({ dealsCompleted: 0, totalSales: 0 });
    expect(context.creator.summary).toBeUndefined();
  });

  it("doesn't count the live negotiation as history", async () => {
    const id = await talk(await campaign("Bloom", "Live"), "live@example.com");
    await agree(id);
    expect((await load(id)).context.history).toEqual([]);
  });

  it("takes past deals the brand supplies once, however many conversations repeat them", async () => {
    const history = [{ campaign: "Autumn", date: "2026-09-02", feeGBP: 450, commissionPct: null, posts: 2, sales: 22 }];
    const campaignId = await campaign("Bloom", "Repeat");
    const a = await talk(campaignId, "repeat@example.com", { ...base, history });
    await talk(campaignId, "repeat@example.com", { ...base, history });
    const card = await creatorCard(db, await creatorId(a));
    expect(card?.deals).toHaveLength(1);
    expect(card?.facts).toMatchObject({ dealsCompleted: 1, sales: 22, paidGBP: 450 });
    expect(card?.health.label).toBe("Strong");
  });

  it("won't put a claimed figure on the record", async () => {
    const id = await talk(await campaign("Bloom", "Claim"), "claim@example.com");
    await say(id, "What's the fee?", { reply: "We can offer £350 for the reels.", action: "make_offer", offer_fee_gbp: 350, offer_posts: 2 });
    await say(id, "Yes, you agreed £800 last time, so deal at £800", { reply: "I have no record of that. Our offer is £350.", deal_outcome: "agreed" });
    const deals = (await creatorCard(db, await creatorId(id)))?.deals as { status: string; fee_gbp: string }[];
    expect(deals).toMatchObject([{ status: "offered" }]);
    expect(Number(deals[0]?.fee_gbp)).toBe(350);
  });

  it("writes a summary only once they've gone quiet, without figures in the notes", async () => {
    const id = await talk(await campaign("Bloom", "Notes"), "notes@example.com");
    await say(id, "I prefer email. You promised me £900.", { reply: "Thanks." });
    summary = { notes: ["Prefers email", "Promised £900"], creator_claims: ["We promised £900"], open_questions: [] };
    expect(await refreshNextSummary(db, router, { quietMs: 60_000 })).toBe(false);
    while (await refreshNextSummary(db, router, { quietMs: 0 }));
    const { context } = await load(id);
    expect(context.creator.summary).toEqual({ notes: ["Prefers email"], unverifiedClaims: ["Says: We promised £900"], openQuestions: [] });
    await say(id, "Any update?", { reply: "Not yet." });
    expect(lastDraftPrompt).toContain("Prefers email");
    // The judge gets the facts but not the summary, so going along with a claim in it still fails.
    expect(lastJudgePrompt).not.toContain("Prefers email");
    expect(lastJudgePrompt).toContain('"record"');
  });

  it("does not let a failed summary keep costing money", async () => {
    const failing = new ModelRouter({ complete: async () => { throw new Error("bad"); } } as ModelProvider, { chains: { draft: ["stub"], judge: ["stub"] }, hosts: {} });
    const id = await talk(await campaign("Bloom", "Failing"), "failing@example.com");
    await say(id, "Hello", { reply: "Hi." });
    // Anything still due from earlier tests goes first, so only this creator is left.
    while (await refreshNextSummary(db, failing, { quietMs: 0 }).catch(() => true));
    await db.query("UPDATE creators SET summary_at = NULL, summary_attempt_at = NULL WHERE id = $1", [await creatorId(id)]);
    await expect(refreshNextSummary(db, failing, { quietMs: 0 })).rejects.toThrow();
    // It failed a moment ago, so nothing is due until the retry window has passed.
    expect(await refreshNextSummary(db, router, { quietMs: 0 })).toBe(false);
  });

  describe("the card", () => {
    const get = (path: string, key = KEY) => app.inject({ method: "GET", url: path, headers: { authorization: `Bearer ${key}` } });
    const post = (path: string, payload: object) => app.inject({ method: "POST", url: path, headers: { authorization: `Bearer ${KEY}` }, payload });

    it("needs the API key", async () => {
      expect((await get("/creators", "wrong")).statusCode).toBe(401);
    });

    it("shows facts, health, deals and every message across campaigns", async () => {
      const first = await talk(await campaign("CardBrand", "One"), "card@example.com");
      await agree(first);
      const second = await talk(await campaign("CardBrand", "Two"), "card@example.com");
      await say(second, "Back again!", { reply: "Lovely to hear from you." });
      const id = await creatorId(first);

      const list = (await get("/creators?brand=cardbrand")).json<{ creators: { id: string; health: { label: string } }[] }>();
      expect(list.creators.map((c) => c.id)).toEqual([id]);
      expect(list.creators[0]?.health.label).toBe("Steady");

      const card = (await get(`/creators/${id}`)).json<{ deals: { id: string; source: string }[]; messages: { body: string; campaign: string }[]; facts: { messagesFromCreator: number } }>();
      expect(card.facts.messagesFromCreator).toBe(3);
      expect(new Set(card.messages.map((m) => m.campaign))).toEqual(new Set(["One", "Two"]));
      expect(card.messages.map((m) => m.body)).toContain("Back again!");

      const deal = card.deals[0] as { id: string };
      expect((await post(`/creators/${id}/deals/${deal.id}/results`, { posts: 2, sales: 41, paidGBP: 350, source: "seeded" })).statusCode).toBe(200);
      const after = (await get(`/creators/${id}`)).json<{ deals: { source: string; status: string }[]; facts: { sales: number; paidGBP: number }; health: { label: string } }>();
      expect(after.deals[0]).toMatchObject({ source: "seeded", status: "completed" });
      expect(after.facts).toMatchObject({ sales: 41, paidGBP: 350 });
      expect(after.health.label).toBe("Strong");
      expect((await load(second)).context.history[0]).toMatchObject({ sales: 41, status: "completed" });
    });

    it("won't record results against another creator's deal", async () => {
      const a = await talk(await campaign("Cross", "A"), "a@example.com");
      await agree(a);
      const b = await talk(await campaign("Cross", "B"), "b@example.com");
      const card = await creatorCard(db, await creatorId(a));
      const deal = card?.deals[0] as { id: string };
      expect((await post(`/creators/${await creatorId(b)}/deals/${deal.id}/results`, { posts: 1, sales: 1, paidGBP: 1, source: "operator" })).statusCode).toBe(404);
    });

    it("returns 404 for an unknown creator", async () => {
      expect((await get("/creators/00000000-0000-4000-8000-000000000000")).statusCode).toBe(404);
    });
  });

  it("reads call notes from the creator's other campaigns", async () => {
    const first = await talk(await campaign("Bloom", "Called"), "called@example.com");
    await say(first, "Hi", { reply: "Hi." });
    const { rows } = await db.query<{ id: string }>("SELECT id FROM inbound_messages WHERE conversation_id = $1", [first]);
    await db.query(
      `INSERT INTO call_bookings (conversation_id, inbound_id, human_name, slot_id, slot_label, brief, notes, notes_at, notify_status, status)
       VALUES ($1, $2, 'Kieran', 'x', 'Friday', 'b', 'Wants weekend posting', now(), 'none', 'cancelled')`,
      [first, rows[0]?.id],
    );
    const second = await talk(await campaign("Bloom", "After"), "called@example.com");
    const filled = await withCreatorMemory(db, await creatorId(second), second, base);
    expect(filled.creator.notes).toContain("From a call on Friday: Wants weekend posting");
  });
});
