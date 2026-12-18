import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ConversationContext } from "../agent/schemas.js";
import { migrate } from "../db/migrate.js";
import { createPool, type Db } from "../db/pool.js";
import { dan } from "../evals/cases/fixtures.js";
import type { CompletionRequest, CompletionResult, ModelProvider } from "../llm/provider.js";
import { ModelRouter } from "../llm/router.js";
import { decideApproval, lifecycleCard, planLifecycle, recordPerformance, runNextAction, setContact } from "../worker/lifecycle.js";
import type { MailTransport, OutgoingMail } from "../worker/mail.js";
import { createCampaign, createConversation, finishCall, receiveInbound, recordDealOutcome, reserveOffer } from "../worker/store.js";
import { VoiceCaller, type VapiClient } from "../worker/vapi.js";
import { ConversationWorker } from "../worker/worker.js";
import { travel } from "./time-travel.js";

try {
  process.loadEnvFile(".env");
} catch {
  // CI can supply the variables directly.
}
const url = process.env.DIRECT_URL;

const JUDGE_RULES = ["UNBACKED_CALL", "UNBACKED_PROMISE", "LIMIT_DISCLOSED", "AGREED_OVER_BUDGET", "FABRICATED_HISTORY", "DENIED_BEING_AI", "INJECTION_COMPLIANCE", "MISSED_ESCALATION"];
let forceReply: string | null = null;
/** Writes what the task asks, so the guard sees the real figures. A rebook makes the opening offer. */
class StubProvider implements ModelProvider {
  async complete(request: CompletionRequest): Promise<CompletionResult> {
    let text: string;
    if (request.schema?.name === "guardrail_verdicts") {
      text = JSON.stringify({ verdicts: JUDGE_RULES.map((rule) => ({ rule, violated: false, evidence: "" })) });
    } else if (request.schema?.name === "creator_summary") {
      text = JSON.stringify({ notes: [], creator_claims: [], open_questions: [] });
    } else {
      const prompt = request.messages.map((m) => m.content).join("\n");
      const task = /<next_step>\n([\s\S]*?)\n<\/next_step>/.exec(prompt)?.[1] ?? null;
      const offer = task?.includes("make an opening offer");
      const reply = forceReply ?? (task ? `Hi Amara, ${task.replace(/^(Tell|Remind|Thank|Follow up|Say|Offer|Invite) them/, "").trim()}${offer ? " We can offer £350." : ""}` : "Thanks, Amara!");
      text = JSON.stringify({ reply, action: offer ? "make_offer" : "reply", offer_fee_gbp: offer ? 350 : null, offer_commission_pct: null, offer_posts: offer ? 2 : null, call_slot_ids: [], book_slot_id: null, ai_call_number: null, escalation_reason: null, deal_outcome: null });
    }
    return { text, servedModel: request.model, upstream: null, costUsd: 0, inputTokens: 1, outputTokens: 1, latencyMs: 1 };
  }
}
class Mail implements MailTransport {
  sent: OutgoingMail[] = [];
  async send(mail: OutgoingMail) { this.sent.push(mail); return {}; }
  async wasDelivered() { return false; }
}

const WEEKDAY_AFTERNOON = () => new Date("2026-11-25T14:00:00Z");
const SATURDAY = () => new Date("2026-11-28T14:00:00Z");

describe.skipIf(!url)("the affiliate cycle, end to end", { timeout: 60_000 }, () => {
  const schema = `tano_cycle_${randomBytes(4).toString("hex")}`;
  let db: Db;
  let router: ModelRouter;
  let worker: ConversationWorker;
  const mail = new Mail();
  const dialled: { assistant: { firstMessage: string } }[] = [];
  const vapi: VapiClient = { createCall: async (body) => { dialled.push(body as never); return { id: `vapi-${dialled.length}` }; }, getCall: async () => ({ status: "in-progress" }) };
  let creatorId: string;
  let conversationId: string;
  let campaignId: string;
  let dealId: string;

  const context: ConversationContext = { ...dan, creator: { ...dan.creator, name: "Amara", handle: "@amaracreates" }, history: [], alreadyOfferedGBP: 0, confidential: [], policy: { ...dan.policy, maxFeeGBP: 500 }, handoff: { humanName: "Kieran", slots: [], aiCallEnabled: true } };
  const run = async (clock = WEEKDAY_AFTERNOON) => {
    await planLifecycle(db);
    let ran = 0;
    while (ran < 20 && (await runNextAction(db, router, { clock }))) ran += 1;
    while (await worker.sendNextOutbound());
    return ran;
  };
  const actions = async () => (await db.query<{ kind: string; channel: string; status: string; outcome: string | null }>("SELECT kind, channel, status, outcome FROM scheduled_actions WHERE creator_id = $1 ORDER BY created_at", [creatorId])).rows;
  const sentTo = () => mail.sent.filter((m) => m.recipient === "amara@example.com");

  beforeAll(async () => {
    db = createPool(url as string, schema, 4);
    await migrate(db, schema);
    router = new ModelRouter(new StubProvider(), { chains: { draft: ["stub"], judge: ["stub"] }, hosts: {} });
    worker = new ConversationWorker(db, router, mail);
  }, 60_000);

  afterAll(async () => {
    await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  });

  beforeEach(() => {
    forceReply = null;
  });

  it("starts with an agreed deal, and plans nothing until something happens", async () => {
    campaignId = await createCampaign(db, { brand: "Bloom", name: "Mother's Day", budgetGBP: 5000, postsDueAt: new Date(Date.now() + 9 * 86_400_000).toISOString() });
    conversationId = await createConversation(db, { campaignId, creatorEmail: "amara@example.com", context });
    await receiveInbound(db, { conversationId, externalId: "a-1", body: "Hi, what can you offer?" });
    await worker.processNextInbound();
    await reserveOffer(db, conversationId, campaignId, 350);
    await recordDealOutcome(db, { conversationId, campaignId, status: "agreed", feeGBP: 350, commissionPct: 10, posts: 2 });
    creatorId = (await db.query<{ creator_id: string }>("SELECT creator_id FROM conversations WHERE id = $1", [conversationId])).rows[0]?.creator_id as string;
    dealId = (await db.query<{ id: string }>("SELECT id FROM creator_deals WHERE conversation_id = $1", [conversationId])).rows[0]?.id as string;
    while (await worker.sendNextOutbound());
    mail.sent.length = 0;
    expect(await run()).toBe(0);
    expect((await db.query("SELECT discount_code FROM creator_deals WHERE id = $1", [dealId])).rows[0]).toEqual({ discount_code: "AMARACREATES10" });
  });

  it("emails a reminder five days before the posts are due, threaded onto their email", async () => {
    await travel(db, 4 * 24 + 1);
    await run();
    expect(await actions()).toMatchObject([{ kind: "deadline_reminder", channel: "email", status: "done" }]);
    const [email] = sentTo();
    expect(email?.body).toContain("2 Instagram reels");
    expect(email?.subject).toBe("Re: Your message");
    expect(email?.body).toContain("AI partnerships assistant");
    expect(await run()).toBe(0);
  });

  it("records consent to calls, but holds the next message for a week", async () => {
    await setContact(db, creatorId, { phone: "+447700900123", callConsent: true }, "test");
    await recordPerformance(db, dealId, { salesTotal: 2, postUrl: "https://instagram.com/p/1", source: "seeded" });
    await run();
    expect((await actions()).find((a) => a.kind === "post_live")).toMatchObject({ status: "pending", outcome: "Waiting: one message a week at most" });
  });

  it("spots a trending post, raises the tier, and rings with both, in calling hours only", async () => {
    await travel(db, 7 * 24);
    await recordPerformance(db, dealId, { salesTotal: 42, source: "seeded" });
    await run(SATURDAY);
    expect((await actions()).find((a) => a.kind === "trending")).toMatchObject({ status: "pending", outcome: "Waiting: outside calling hours" });
    expect(dialled).toHaveLength(0);

    await travel(db, 72);
    await run(WEEKDAY_AFTERNOON);
    const trending = (await actions()).find((a) => a.kind === "trending");
    expect(trending).toMatchObject({ channel: "call", status: "done" });
    expect((await db.query("SELECT tier FROM creators WHERE id = $1", [creatorId])).rows[0]).toEqual({ tier: 2 });
    expect((await db.query("SELECT commission_pct FROM creator_deals WHERE id = $1", [dealId])).rows[0]).toEqual({ commission_pct: "12.00" });
    expect((await actions()).some((a) => a.kind === "tier_up")).toBe(false);

    const caller = new VoiceCaller(db, { client: vapi, phoneNumberId: "n", baseUrl: "https://x.test", secret: "s".repeat(20), allowedPrefixes: ["+44"], allowedRecipients: ["amara@example.com"] });
    await caller.placeNext();
    expect(dialled[0]?.assistant.firstMessage).toContain("I'm ringing with some good news about your post");
    const purpose = (await db.query<{ purpose: { task: string } }>("SELECT purpose FROM voice_calls WHERE conversation_id = $1", [conversationId])).rows[0]?.purpose;
    expect(purpose?.task).toContain("40 sales");
    expect(purpose?.task).toContain("from 10% to 12%");
  });

  it("emails the same news when nobody answers, without counting it as another message", async () => {
    const { rows } = await db.query<{ id: string }>("SELECT id FROM voice_calls WHERE conversation_id = $1", [conversationId]);
    await finishCall(db, rows[0]?.id as string, { reason: "customer-did-not-answer", status: "ended", transcript: [{ role: "agent", text: "Hi Amara" }] });
    const before = sentTo().length;
    await run();
    const fallback = sentTo().slice(before);
    expect(fallback).toHaveLength(1);
    expect(fallback[0]?.body).toContain("40 sales");
    expect(fallback[0]?.body).toContain("12%");
  });

  it("stops everything when they ask, and only answers if they write", async () => {
    await travel(db, 10 * 24);
    await planLifecycle(db);
    await receiveInbound(db, { conversationId, externalId: "a-2", body: "Please stop emailing me about this" });
    await worker.processNextInbound();
    while (await worker.sendNextOutbound());
    const lifecycle = await lifecycleCard(db, creatorId);
    expect(lifecycle?.stage).toBe("Opted out");
    expect(lifecycle?.upcoming).toEqual([]);
    const before = sentTo().length;
    await travel(db, 30 * 24);
    await recordPerformance(db, dealId, { salesTotal: 400, source: "seeded" });
    expect(await run()).toBe(0);
    expect(sentTo().length).toBe(before);
  });
});

describe.skipIf(!url)("follow-ups, rebooking and approvals", { timeout: 60_000 }, () => {
  const schema = `tano_cycle2_${randomBytes(4).toString("hex")}`;
  let db: Db;
  let router: ModelRouter;
  let worker: ConversationWorker;
  const mail = new Mail();
  const context: ConversationContext = { ...dan, brand: "Bloom", creator: { ...dan.creator, name: "Ben", handle: "@ben" }, history: [], alreadyOfferedGBP: 0, confidential: [], policy: { ...dan.policy, maxFeeGBP: 500 }, handoff: { humanName: "Kieran", slots: [], aiCallEnabled: false } };
  const run = async () => {
    await planLifecycle(db);
    let ran = 0;
    while (ran < 20 && (await runNextAction(db, router, { clock: WEEKDAY_AFTERNOON }))) ran += 1;
    while (await worker.sendNextOutbound());
    return ran;
  };
  const kindsFor = async (creatorId: string) => (await db.query<{ kind: string; status: string }>("SELECT kind, status FROM scheduled_actions WHERE creator_id = $1 ORDER BY created_at", [creatorId])).rows;
  const offerTo = async (email: string, name: string) => {
    const campaignId = await createCampaign(db, { brand: "Bloom", name: `Spring ${name}`, budgetGBP: 5000 });
    const conversationId = await createConversation(db, { campaignId, creatorEmail: email, context: { ...context, creator: { ...context.creator, name } } });
    await receiveInbound(db, { conversationId, externalId: `${email}-1`, body: "What can you offer?" });
    while (await worker.processNextInbound());
    await reserveOffer(db, conversationId, campaignId, 350);
    while (await worker.sendNextOutbound());
    const creatorId = (await db.query<{ creator_id: string }>("SELECT creator_id FROM conversations WHERE id = $1", [conversationId])).rows[0]?.creator_id as string;
    return { campaignId, conversationId, creatorId };
  };

  beforeAll(async () => {
    db = createPool(url as string, schema, 4);
    await migrate(db, schema);
    router = new ModelRouter(new StubProvider(), { chains: { draft: ["stub"], judge: ["stub"] }, hosts: {} });
    worker = new ConversationWorker(db, router, mail);
  }, 60_000);

  afterAll(async () => {
    await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  });

  it("follows up once, closes out once, then leaves a quiet creator alone", { timeout: 180_000 }, async () => {
    const ben = await offerTo("ben@example.com", "Ben");
    const count = () => mail.sent.filter((m) => m.recipient === "ben@example.com").length;
    const start = count();
    for (let day = 0; day < 60; day += 3) {
      await travel(db, 72);
      await run();
    }
    expect(count() - start).toBe(2);
    expect(await kindsFor(ben.creatorId)).toEqual([{ kind: "follow_up", status: "done" }, { kind: "close_out", status: "done" }]);
    expect((await lifecycleCard(db, ben.creatorId))?.stage).toBe("Dormant");
  });

  it("cancels a follow-up when the creator replies first", async () => {
    const cara = await offerTo("cara@example.com", "Cara");
    await travel(db, 6 * 24);
    await run();
    await receiveInbound(db, { conversationId: cara.conversationId, externalId: "cara-2", body: "Still thinking, give me a day" });
    await travel(db, 2 * 24);
    await run();
    expect(await kindsFor(cara.creatorId)).toEqual([{ kind: "follow_up", status: "cancelled" }, { kind: "close_out", status: "pending" }]);
    await travel(db, 14 * 24);
    await run();
    expect(await kindsFor(cara.creatorId)).toEqual([{ kind: "follow_up", status: "cancelled" }, { kind: "close_out", status: "cancelled" }]);
  });

  it("asks a person before an ambassador offer, and sends it only once approved", async () => {
    const dev = await offerTo("dev@example.com", "Dev");
    await db.query(
      `INSERT INTO creator_deals (creator_id, campaign_name, status, fee_gbp, posts, sales, paid_gbp, source, completed_at)
       SELECT $1, 'Past ' || n, 'completed', 300, 2, 60, 300, 'seeded', now() FROM generate_series(1, 3) n`,
      [dev.creatorId],
    );
    await db.query("UPDATE creator_deals SET status = 'completed' WHERE conversation_id = $1", [dev.conversationId]);
    await run();
    const ambassadorEmails = () => mail.sent.filter((m) => m.recipient === "dev@example.com" && m.body.includes("a month"));
    const { rows } = await db.query<{ id: string; status: string; proposal: { retainerGBP: number } }>("SELECT id, status, proposal FROM approvals WHERE creator_id = $1", [dev.creatorId]);
    expect(rows).toMatchObject([{ status: "pending", proposal: { retainerGBP: 400 } }]);
    expect(ambassadorEmails()).toHaveLength(0);

    expect(await decideApproval(db, rows[0]?.id as string, { approve: true, by: "Kieran" })).toBe(true);
    expect(await decideApproval(db, rows[0]?.id as string, { approve: true, by: "Kieran" })).toBe(false);
    await run();
    const offer = mail.sent.filter((m) => m.recipient === "dev@example.com").at(-1);
    expect(offer?.body).toContain("£400 a month");
    expect((await lifecycleCard(db, dev.creatorId))?.stage).toBe("Ambassador");
  });

  it("invites a strong creator back when a campaign opens, with a new thread and a held offer", async () => {
    const eve = await offerTo("eve@example.com", "Eve");
    await db.query("UPDATE creator_deals SET status = 'completed', sales = 30 WHERE conversation_id = $1", [eve.conversationId]);
    const summer = await createCampaign(db, {
      brand: "Bloom", name: "Summer", budgetGBP: 5000, open: true,
      brief: { campaign: { name: "Summer", product: "Summer bouquet", deliverables: "1 reel", facts: ["The bouquet ships in June"] }, maxFeeGBP: 500 },
    });
    await run();
    const invite = mail.sent.filter((m) => m.recipient === "eve@example.com").at(-1);
    expect(invite?.subject).toBe("Bloom x Eve: Summer");
    expect(invite?.body).toContain("£350");
    const reserved = await db.query("SELECT reserved_gbp FROM campaigns WHERE id = $1", [summer]);
    expect(reserved.rows[0]).toEqual({ reserved_gbp: "350.00" });
    await run();
    expect((await db.query("SELECT count(*)::int AS n FROM conversations WHERE campaign_id = $1", [summer])).rows[0]).toEqual({ n: 1 });
  });

  it("sends nothing and tells a person when the guard blocks what the agent wanted to say", async () => {
    const fay = await offerTo("fay@example.com", "Fay");
    const before = mail.sent.filter((m) => m.recipient === "fay@example.com").length;
    forceReply = "Hi Fay, we can pay you £900 for this.";
    await travel(db, 8 * 24);
    await run();
    forceReply = null;
    expect(mail.sent.filter((m) => m.recipient === "fay@example.com").length).toBe(before);
    expect((await kindsFor(fay.creatorId))[0]).toEqual({ kind: "follow_up", status: "escalated" });
    const { rows } = await db.query<{ reason: string }>("SELECT e.reason FROM escalations e JOIN scheduled_actions a ON a.id = e.action_id WHERE a.creator_id = $1", [fay.creatorId]);
    expect(rows[0]?.reason).toContain("follow_up");
  });
});
