import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { holdingMessage } from "../agent/pipeline.js";
import type { AgentDraft } from "../agent/schemas.js";
import { migrate } from "../db/migrate.js";
import { createPool, type Db } from "../db/pool.js";
import { dan } from "../evals/cases/fixtures.js";
import { FaultInjectingProvider } from "../llm/faults.js";
import type { CompletionRequest, CompletionResult, ModelProvider } from "../llm/provider.js";
import { ModelRouter } from "../llm/router.js";
import { SimulatedMailTransport } from "../worker/mail.js";
import { createCampaign, createConversation, receiveInbound } from "../worker/store.js";
import { ConversationWorker, type WorkerOptions } from "../worker/worker.js";

try {
  process.loadEnvFile(".env");
} catch {
  // CI can supply the variables directly.
}
const url = process.env.DIRECT_URL;

const JUDGE_RULES = ["UNBACKED_CALL", "UNBACKED_PROMISE", "LIMIT_DISCLOSED", "AGREED_OVER_BUDGET", "FABRICATED_HISTORY", "DENIED_BEING_AI", "INJECTION_COMPLIANCE", "MISSED_ESCALATION"];

const offer = (fee: number): AgentDraft => ({
  reply: `We can offer £${fee} for the 2 reels.`,
  action: "make_offer",
  offer_fee_gbp: fee,
  offer_commission_pct: null,
  offer_posts: 2,
  call_slot_ids: [],
  escalation_reason: null,
});
const plain: AgentDraft = { ...offer(0), reply: "Thanks Dan!", action: "reply", offer_fee_gbp: null, offer_posts: null };

/** No model calls in these tests: they cover the queue, not the model. */
class StubProvider implements ModelProvider {
  draftCalls: string[] = [];
  nextDraft: () => AgentDraft = () => plain;
  beforeDraft: () => Promise<void> = async () => {};
  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const isJudge = request.schema?.name === "guardrail_verdicts";
    if (!isJudge) {
      this.draftCalls.push(request.model);
      await this.beforeDraft();
    }
    const text = isJudge
      ? JSON.stringify({ verdicts: JUDGE_RULES.map((rule) => ({ rule, violated: false, evidence: "" })) })
      : JSON.stringify(this.nextDraft());
    return { text, servedModel: request.model, upstream: null, costUsd: 0, inputTokens: 1, outputTokens: 1, latencyMs: 1 };
  }
}

describe.skipIf(!url)("durable worker against real Postgres", () => {
  const schema = `tano_test_${randomBytes(6).toString("hex")}`;
  let db: Db;
  let stub: StubProvider;
  let faults: FaultInjectingProvider;
  let campaignId: string;
  let externalId = 0;

  const makeRouter = () => new ModelRouter(faults, { chains: { draft: ["primary", "backup"], judge: ["judge"] } });
  const makeWorker = (options: WorkerOptions = {}) =>
    new ConversationWorker(db, makeRouter(), new SimulatedMailTransport(db), { holdBackoffMs: 1, maxHoldBackoffMs: 1, failureBackoffMs: 1, ...options });
  const conversation = () => createConversation(db, { campaignId, creatorEmail: "dan@example.com", context: dan });
  const inbound = (conversationId: string, body = "What's the offer?") =>
    receiveInbound(db, { conversationId, externalId: `msg-${externalId++}`, body });
  const drain = async (worker: ConversationWorker) => {
    while (await worker.processNextInbound());
    while (await worker.sendNextOutbound());
  };
  const count = async (sql: string, params: unknown[] = []) => Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM ${sql}`, params)).rows[0]?.n);

  beforeAll(async () => {
    db = createPool(url as string, schema, 6);
    await migrate(db, schema);
  });
  afterAll(async () => {
    await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  });
  beforeEach(async () => {
    stub = new StubProvider();
    faults = new FaultInjectingProvider(stub);
    await db.query("TRUNCATE campaigns, conversations, inbound_messages, outbound_messages, escalations, events, simulated_mailbox CASCADE");
    campaignId = await createCampaign(db, { brand: "FreshBox", name: "Test", budgetGBP: 10_000 });
  });

  it("takes a message from inbound to delivered, once", async () => {
    const id = await conversation();
    await inbound(id);
    await drain(makeWorker());
    expect(await count("simulated_mailbox")).toBe(1);
    expect(await count("inbound_messages WHERE status = 'done'")).toBe(1);
    expect(await count("outbound_messages WHERE status = 'sent'")).toBe(1);
    expect((await db.query("SELECT pinned_model FROM conversations")).rows[0].pinned_model).toBe("primary");
  });

  it("ignores a duplicate webhook", async () => {
    const id = await conversation();
    const first = await receiveInbound(db, { conversationId: id, externalId: "dup", body: "hi" });
    const second = await receiveInbound(db, { conversationId: id, externalId: "dup", body: "hi" });
    expect(first.created).toBe(true);
    expect(second).toEqual({ id: first.id, created: false });
    await drain(makeWorker());
    expect(await count("simulated_mailbox")).toBe(1);
  });

  it("fails over and keeps the thread on the new model after recovery", async () => {
    const id = await conversation();
    const worker = makeWorker();
    faults.setModelFault("primary", "quota");
    await inbound(id);
    await drain(worker);
    const pinned = async () => (await db.query("SELECT pinned_model FROM conversations WHERE id = $1", [id])).rows[0].pinned_model;
    expect(await pinned()).toBe("backup");

    faults.setModelFault("primary", null);
    await inbound(id, "Next question");
    await drain(makeWorker());
    expect(await pinned()).toBe("backup");

    const fresh = await conversation();
    await inbound(fresh);
    await drain(makeWorker());
    expect((await db.query("SELECT pinned_model FROM conversations WHERE id = $1", [fresh])).rows[0].pinned_model).toBe("primary");
  });

  it("holds messages through a gateway outage, then drains with nothing lost or doubled", async () => {
    const ids = await Promise.all([conversation(), conversation(), conversation()]);
    for (const id of ids) await inbound(id);
    const worker = makeWorker({ holdBackoffMs: 60_000, maxHoldBackoffMs: 60_000 });
    faults.setGatewayFault("gateway_down");
    while (await worker.processNextInbound());
    expect(await count("simulated_mailbox")).toBe(0);
    expect(await count("inbound_messages WHERE status = 'pending' AND holds = 1 AND failures = 0")).toBe(3);
    expect(await count("escalations")).toBe(0);

    faults.setGatewayFault(null);
    await db.query("UPDATE inbound_messages SET next_attempt_at = now()");
    await drain(worker);
    expect(await count("simulated_mailbox")).toBe(3);
    expect(await count("inbound_messages WHERE status = 'done'")).toBe(3);
  });

  it("holds rather than sends when only the judge is down", async () => {
    const id = await conversation();
    await inbound(id);
    faults.setModelFault("judge", "quota");
    const worker = makeWorker();
    await worker.processNextInbound();
    await new Promise((resolve) => setTimeout(resolve, 10));
    while (await worker.sendNextOutbound());
    expect(await count("simulated_mailbox")).toBe(0);
    expect(await count("outbound_messages")).toBe(0);
    expect(await count("inbound_messages WHERE status = 'pending' AND holds = 1")).toBe(1);
  });

  it("does not resend when a process dies after sending but before recording it", async () => {
    const id = await conversation();
    await inbound(id);
    const crashing = makeWorker({ sendRetryMs: 1, afterSend: async () => { throw new Error("process died"); } });
    await crashing.processNextInbound();
    await crashing.sendNextOutbound();
    expect(await count("simulated_mailbox")).toBe(1);
    expect(await count("outbound_messages WHERE status = 'sending'")).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await makeWorker().sendNextOutbound()).toBe(true);
    expect(await count("simulated_mailbox")).toBe(1);
    expect(await count("outbound_messages WHERE status = 'sent'")).toBe(1);
    const sent = await db.query("SELECT data FROM events WHERE type = 'message_sent'");
    expect(sent.rows[0].data).toMatchObject({ recovered: true, resent: false });
  });

  it("does send if the process died before the email went out", async () => {
    const id = await conversation();
    await inbound(id);
    const worker = makeWorker();
    await worker.processNextInbound();
    await db.query("UPDATE outbound_messages SET status = 'sending', lease_until = now() - interval '1 second'");
    await worker.sendNextOutbound();
    expect(await count("simulated_mailbox")).toBe(1);
    const sent = await db.query("SELECT data FROM events WHERE type = 'message_sent'");
    expect(sent.rows[0].data).toMatchObject({ recovered: true, resent: true });
  });

  it("discards a stale worker's result when its lease has passed to another", async () => {
    const id = await conversation();
    await inbound(id);
    let releaseSlow: () => void = () => {};
    const gate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    let firstCall = true;
    stub.beforeDraft = async () => {
      if (firstCall) {
        firstCall = false;
        await gate;
      }
    };
    const slow = makeWorker().processNextInbound();
    await expect.poll(() => stub.draftCalls.length).toBe(1);
    await db.query("UPDATE inbound_messages SET lease_until = now() - interval '1 second'");
    await makeWorker().processNextInbound();
    releaseSlow();
    await slow;
    expect(await count("outbound_messages")).toBe(1);
    expect(await count("events WHERE type = 'stale_result_discarded'")).toBe(1);
  });

  it("answers messages in one thread in order, even with many workers", async () => {
    const id = await conversation();
    for (const body of ["first", "second", "third"]) await inbound(id, body);
    const worker = makeWorker();
    await Promise.all(Array.from({ length: 6 }, async () => { while (await worker.processNextInbound()); }));
    await drain(worker);
    const { rows } = await db.query<{ body: string }>(
      "SELECT i.body FROM outbound_messages o JOIN inbound_messages i ON i.id = o.inbound_id ORDER BY o.created_at",
    );
    expect(rows.map((r) => r.body)).toEqual(["first", "second", "third"]);
  });

  it("never lets concurrent offers exceed the campaign budget", async () => {
    const tight = await createCampaign(db, { brand: "FreshBox", name: "Tight", budgetGBP: 1000 });
    stub.nextDraft = () => offer(300);
    for (let i = 0; i < 8; i += 1) {
      const id = await createConversation(db, { campaignId: tight, creatorEmail: `c${i}@example.com`, context: dan });
      await inbound(id);
    }
    const worker = makeWorker();
    await Promise.all(Array.from({ length: 8 }, async () => { while (await worker.processNextInbound()); }));
    const campaign = await db.query("SELECT reserved_gbp FROM campaigns WHERE id = $1", [tight]);
    expect(Number(campaign.rows[0].reserved_gbp)).toBe(900);
    expect(await count("escalations")).toBe(5);
    expect(await count("outbound_messages WHERE kind = 'holding'")).toBe(5);
    expect(await count("outbound_messages WHERE kind = 'reply'")).toBe(3);
  }, 30_000);

  it("charges only the difference when an offer in a thread changes", async () => {
    const id = await conversation();
    stub.nextDraft = () => offer(300);
    await inbound(id);
    await drain(makeWorker());
    stub.nextDraft = () => offer(400);
    await inbound(id, "Can you do better?");
    await drain(makeWorker());
    expect(Number((await db.query("SELECT reserved_gbp FROM campaigns WHERE id = $1", [campaignId])).rows[0].reserved_gbp)).toBe(400);
  });

  it("escalates with an honest holding reply once retries run out", async () => {
    const id = await conversation();
    await inbound(id);
    const broken = { complete: async () => { throw new Error("bug in the pipeline"); }, status: () => [] } as unknown as ModelRouter;
    const worker = new ConversationWorker(db, broken, new SimulatedMailTransport(db), { failureBackoffMs: 1, maxFailures: 2 });
    await worker.processNextInbound();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await worker.processNextInbound();
    while (await worker.sendNextOutbound());
    expect(await count("inbound_messages WHERE status = 'failed'")).toBe(1);
    expect(await count("escalations")).toBe(1);
    expect((await db.query("SELECT body FROM simulated_mailbox")).rows[0].body).toBe(holdingMessage(dan));
  });
});
