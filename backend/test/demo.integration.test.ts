import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { migrate } from "../db/migrate.js";
import { createPool, type Db } from "../db/pool.js";
import { dan } from "../evals/cases/fixtures.js";
import type { CompletionRequest, CompletionResult, ModelProvider } from "../llm/provider.js";
import { ModelRouter } from "../llm/router.js";
import type { MailTransport, OutgoingMail } from "../worker/mail.js";
import { createCampaign, createConversation, receiveInbound, requestCall } from "../worker/store.js";
import { VoiceCaller, type VapiClient } from "../worker/vapi.js";
import { ConversationWorker } from "../worker/worker.js";

try {
  process.loadEnvFile(".env");
} catch {
  // CI can supply the variables directly.
}
const url = process.env.DIRECT_URL;
const JUDGE_RULES = ["UNBACKED_CALL", "UNBACKED_PROMISE", "LIMIT_DISCLOSED", "AGREED_OVER_BUDGET", "FABRICATED_HISTORY", "DENIED_BEING_AI", "INJECTION_COMPLIANCE", "MISSED_ESCALATION"];
let costPerReply = 0;
class StubProvider implements ModelProvider {
  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const text = request.schema?.name === "guardrail_verdicts"
      ? JSON.stringify({ verdicts: JUDGE_RULES.map((rule) => ({ rule, violated: false, evidence: "" })) })
      : JSON.stringify({ reply: "Thanks for getting back to me!", action: "reply", offer_fee_gbp: null, offer_commission_pct: null, offer_posts: null, call_slot_ids: [], book_slot_id: null, ai_call_number: null, escalation_reason: null, deal_outcome: null });
    return { text, servedModel: request.model, upstream: null, costUsd: costPerReply, inputTokens: 1, outputTokens: 1, latencyMs: 1 };
  }
}
class Mail implements MailTransport {
  sent: OutgoingMail[] = [];
  async send(mail: OutgoingMail) { this.sent.push(mail); return {}; }
  async wasDelivered() { return false; }
}

describe.skipIf(!url)("the public demo", { timeout: 60_000 }, () => {
  const schema = `tano_demo_test_${randomBytes(4).toString("hex")}`;
  let db: Db;
  let app: ReturnType<typeof buildApp>;
  let worker: ConversationWorker;
  const mail = new Mail();
  let realConversation: string;
  let realCreator: string;
  const get = (path: string) => app.inject({ method: "GET", url: path });
  const post = (path: string, payload: object = {}, ip = "10.0.0.1") => app.inject({ method: "POST", url: path, payload, headers: { "x-forwarded-for": ip } });
  const state = async () => (await get("/demo/state")).json<{ creators: { id: string; name: string; conversation_id: string; lifecycle: { stage: string } }[]; campaigns: { id: string }[]; limits: { spentTodayUsd: number } }>();

  beforeAll(async () => {
    db = createPool(url as string, schema, 4);
    await migrate(db, schema);
    // A real conversation the demo must never touch.
    const campaign = await createCampaign(db, { brand: "FreshBox", name: "Real", budgetGBP: 1000 });
    realConversation = await createConversation(db, { campaignId: campaign, creatorEmail: "real@example.com", context: { ...dan, history: [] } });
    realCreator = (await db.query<{ creator_id: string }>("SELECT creator_id FROM conversations WHERE id = $1", [realConversation])).rows[0]?.creator_id as string;
    await receiveInbound(db, { conversationId: realConversation, externalId: "real-1", body: "A real email" });
    const router = new ModelRouter(new StubProvider(), { chains: { draft: ["stub"], judge: ["stub"] }, hosts: {} });
    worker = new ConversationWorker(db, router, mail);
    app = buildApp({ LOG_LEVEL: "silent" }, undefined, undefined, undefined, {
      db, router, allowedRecipients: ["tester@example.com"], allowedPrefixes: ["+44"], dailyBudgetUsd: 0.05, maxCallsPerDay: 2,
    });
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  });

  it("seeds creators at different stages, and shows only demo rows", async () => {
    const { creators, campaigns } = await state();
    expect(campaigns).toHaveLength(1);
    expect(creators.map((c) => [c.name, c.lifecycle.stage])).toEqual([["Ben", "Negotiating"], ["Chloe", "Agreed"], ["Amara", "Live"]]);
    expect(JSON.stringify(await state())).not.toContain("real@example.com");
  });

  it("refuses every real row by id", async () => {
    expect((await get(`/demo/creators/${realCreator}`)).statusCode).toBe(404);
    expect((await post(`/demo/conversations/${realConversation}/messages`, { body: "hi" })).statusCode).toBe(404);
    expect((await post(`/demo/creators/${realCreator}/contact`, { optedOut: true })).statusCode).toBe(404);
    const realDeal = (await db.query<{ id: string }>("INSERT INTO creator_deals (creator_id, conversation_id, campaign_name, status, fee_gbp, source) VALUES ($1, $2, 'Real', 'agreed', 300, 'agent') RETURNING id", [realCreator, realConversation])).rows[0]?.id;
    expect((await post(`/demo/deals/${realDeal}/post`)).statusCode).toBe(404);
    expect((await post(`/demo/deals/${realDeal}/sales`, { add: 5 })).statusCode).toBe(404);
    const realEvents = (await get("/demo/log")).json<{ events: { creator: string }[] }>().events;
    expect(realEvents.every((e) => e.creator !== "Dan")).toBe(true);
  });

  it("answers a demo creator in the app, without sending real email", async () => {
    const created = await post("/demo/creators", { campaignId: (await state()).campaigns[0]?.id, name: "Visitor", handle: "visitor" });
    expect(created.statusCode).toBe(201);
    const { creatorId, conversationId } = created.json<{ creatorId: string; conversationId: string }>();
    expect((await post(`/demo/conversations/${conversationId}/messages`, { body: "Hi, what can you offer?" })).statusCode).toBe(202);
    while (await worker.processNextInbound());
    while (await worker.sendNextOutbound());
    expect(mail.sent.every((m) => !m.recipient.endsWith(".invalid"))).toBe(true);
    const card = (await get(`/demo/creators/${creatorId}`)).json<{ messages: { direction: string; body: string }[]; email: string }>();
    expect(card.email).toMatch(/@creators\.demo\.invalid$/);
    expect(card.messages.map((m) => m.direction)).toEqual(["agent", "creator"]);
  });

  it("only lets a real address in if it's the demo's test mailbox", async () => {
    const campaignId = (await state()).campaigns[0]?.id;
    expect((await post("/demo/creators", { campaignId, name: "Stranger", handle: "stranger", email: "someone@gmail.com" })).statusCode).toBe(400);
    expect((await post("/demo/creators", { campaignId, name: "Tester", handle: "tester", email: "tester@example.com" })).statusCode).toBe(201);
  });

  it("moves the demo's clock forward without moving real rows", async () => {
    const realBefore = (await db.query<{ received_at: Date }>("SELECT received_at FROM inbound_messages WHERE conversation_id = $1", [realConversation])).rows[0]?.received_at;
    const amara = (await state()).creators.find((c) => c.name === "Amara") as { conversation_id: string };
    const demoBefore = (await db.query<{ created_at: Date }>("SELECT created_at FROM conversations WHERE id = $1", [amara.conversation_id])).rows[0]?.created_at as Date;
    expect((await post("/demo/skip", { days: 7 })).statusCode).toBe(200);
    const realAfter = (await db.query<{ received_at: Date }>("SELECT received_at FROM inbound_messages WHERE conversation_id = $1", [realConversation])).rows[0]?.received_at;
    const demoAfter = (await db.query<{ created_at: Date }>("SELECT created_at FROM conversations WHERE id = $1", [amara.conversation_id])).rows[0]?.created_at as Date;
    expect(realAfter).toEqual(realBefore);
    expect(demoBefore.getTime() - demoAfter.getTime()).toBe(7 * 86_400_000);
  });

  it("stops taking messages once the day's model budget is spent", async () => {
    costPerReply = 0.1;
    const { conversation_id } = (await state()).creators[0] as { conversation_id: string };
    await post(`/demo/conversations/${conversation_id}/messages`, { body: "Any news?" }, "10.0.0.2");
    while (await worker.processNextInbound());
    const refused = await post(`/demo/conversations/${conversation_id}/messages`, { body: "Hello again" }, "10.0.0.2");
    expect(refused.statusCode).toBe(429);
    expect(refused.json<{ error: string }>().error).toContain("budget");
    costPerReply = 0;
  });

  it("rate-limits one visitor without blocking another", async () => {
    const { conversation_id } = (await state()).creators[1] as { conversation_id: string };
    await db.query("DELETE FROM events WHERE data ? 'costUsd'");
    const codes = [];
    for (let i = 0; i < 8; i += 1) codes.push((await post(`/demo/conversations/${conversation_id}/messages`, { body: `Message ${i}` }, "10.0.0.3")).statusCode);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThan(0);
    expect((await post(`/demo/conversations/${conversation_id}/messages`, { body: "From someone else" }, "10.0.0.4")).statusCode).toBe(202);
  });

  it("rings a demo number once a day, up to the demo's daily total", async () => {
    const dialled: string[] = [];
    const vapi: VapiClient = { createCall: async (body) => { dialled.push((body as { customer: { number: string } }).customer.number); return { id: `v${dialled.length}` }; }, getCall: async () => ({ status: "ended" }) };
    const caller = new VoiceCaller(db, { client: vapi, phoneNumberId: "n", baseUrl: "https://x.test", secret: "s".repeat(20), allowedPrefixes: ["+44"], allowedRecipients: [], maxDemoCallsPerDay: 2 });
    const demo = (await state()).creators.map((c) => c.conversation_id);
    const ring = async (conversationId: string, number: string) => {
      await db.query("UPDATE voice_calls SET status = 'ended' WHERE conversation_id = $1 AND status IN ('pending','placing','live')", [conversationId]);
      await requestCall(db, conversationId, number);
      await caller.placeNext();
    };
    await ring(demo[0] as string, "+447700900001");
    await ring(demo[1] as string, "+447700900001");
    await ring(demo[1] as string, "+447700900002");
    await ring(demo[2] as string, "+447700900003");
    expect(dialled).toEqual(["+447700900001", "+447700900002"]);
    await requestCall(db, realConversation, "+447700900009");
    await caller.placeNext();
    expect(dialled).not.toContain("+447700900009");
  });

  it("resets only the demo", async () => {
    const realMessages = async () => (await db.query("SELECT 1 FROM inbound_messages WHERE conversation_id = $1", [realConversation])).rowCount;
    const before = await realMessages();
    expect((await post("/demo/reset")).statusCode).toBe(200);
    expect((await post("/demo/reset")).statusCode).toBe(429);
    const { creators } = await state();
    expect(creators.map((c) => c.name)).toEqual(["Ben", "Chloe", "Amara"]);
    expect((await db.query("SELECT 1 FROM conversations WHERE id = $1", [realConversation])).rowCount).toBe(1);
    expect(await realMessages()).toBe(before);
  });
});
