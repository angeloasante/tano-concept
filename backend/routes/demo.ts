import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { creatorHealth } from "../agent/memory.js";
import type { Db } from "../db/pool.js";
import type { ModelRouter } from "../llm/router.js";
import { addDemoCreator, createDemoCampaign, demoSpendToday, demoTravel, isDemoConversation, RateLimiter, resetDemo, seedDemo } from "../worker/demo.js";
import { decideApproval, lifecycleCard, planLifecycle, recordPerformance, runNextAction, setContact } from "../worker/lifecycle.js";
import { creatorCard, creatorFacts } from "../worker/memory.js";
import { isAllowedRecipient } from "../worker/sendcomms.js";
import { receiveInbound, recordEvent } from "../worker/store.js";

export type DemoDeps = {
  db: Db;
  router: ModelRouter;
  /** Real addresses a demo creator may use, such as a test mailbox. Anything else gets an in-app address. */
  allowedRecipients: readonly string[];
  allowedPrefixes: readonly string[];
  dailyBudgetUsd: number;
  maxCallsPerDay: number;
  /** Called after a change, so the worker picks it up without waiting for its next poll. */
  wake?: () => void;
};

const Id = z.object({ id: z.uuid() });
const CampaignBody = z.object({
  name: z.string().trim().min(2).max(60),
  product: z.string().trim().min(2).max(120),
  deliverables: z.string().trim().min(2).max(80),
  facts: z.array(z.string().trim().min(3).max(200)).max(6),
  budgetGBP: z.number().int().min(500).max(50_000),
  maxFeeGBP: z.number().int().min(50).max(2_000),
  postsDueInDays: z.number().int().min(3).max(60),
  tier2FromSales: z.number().int().min(5).max(500),
  tier1Pct: z.number().min(0).max(20),
  tier2Pct: z.number().min(0).max(25),
  open: z.boolean(),
}).refine((c) => c.tier2Pct >= c.tier1Pct, "The second tier should pay at least as much as the first");
const CreatorBody = z.object({
  campaignId: z.uuid(),
  name: z.string().trim().min(1).max(40),
  handle: z.string().trim().regex(/^@?[A-Za-z0-9_.]{2,30}$/),
  email: z.email().optional(),
});
const MessageBody = z.object({ body: z.string().trim().min(1).max(2_000) });
const SalesBody = z.object({ add: z.number().int().min(1).max(200) });
const SkipBody = z.object({ days: z.number().int().min(1).max(14) });
const ContactBody = z.object({ phone: z.string().regex(/^\+[1-9]\d{7,14}$/).optional(), callConsent: z.boolean().optional(), optedOut: z.boolean().optional() });
const DecisionBody = z.object({ decision: z.enum(["approve", "decline"]) });

const MAX_CAMPAIGNS = 12;
const MAX_CREATORS = 60;

/**
 * The public side of the demo. Every route works only on rows marked as demo, so a visitor can't
 * read or change a real conversation. There is no login, so spending, calls and writes are capped.
 */
export const demoRoutes =
  (deps: DemoDeps): FastifyPluginAsync =>
  async (app) => {
    const { db, router, allowedRecipients, allowedPrefixes, dailyBudgetUsd, maxCallsPerDay } = deps;
    const limiter = new RateLimiter();

    if (!(await db.query("SELECT 1 FROM campaigns WHERE demo LIMIT 1")).rowCount) await seedDemo(db);

    app.setErrorHandler(async (err, request, reply) => {
      if (err instanceof z.ZodError) return reply.code(400).send({ error: err.issues[0]?.message ?? "Invalid request" });
      request.log.error(err);
      return reply.code(500).send({ error: "Something went wrong" });
    });

    const limit = (request: FastifyRequest, reply: FastifyReply, name: string, count: number, windowMs: number) => {
      if (limiter.allow(`${request.ip}:${name}`, count, windowMs)) return false;
      void reply.code(429).send({ error: "Too many requests. Wait a moment and try again." });
      return true;
    };
    const overBudget = async (reply: FastifyReply) => {
      if ((await demoSpendToday(db)) < dailyBudgetUsd) return false;
      void reply.code(429).send({ error: "Today's demo budget for model calls is used up. It resets over the next 24 hours." });
      return true;
    };
    const demoCreator = async (id: string) => (await db.query("SELECT 1 FROM creators WHERE id = $1 AND demo", [id])).rowCount === 1;
    const demoDeal = async (id: string) => (await db.query("SELECT 1 FROM creator_deals d JOIN creators c ON c.id = d.creator_id WHERE d.id = $1 AND c.demo", [id])).rowCount === 1;
    const mask = (email: string) => (email.endsWith(".invalid") ? email : email.replace(/^(.{2}).*(@.*)$/, "$1…$2"));

    app.get("/demo/state", async () => {
      const [campaigns, creators, approvals, escalations, spend, calls] = await Promise.all([
        db.query(
          `SELECT id, name, budget_gbp, reserved_gbp, open, posts_due_at, brief, rules, created_at FROM campaigns WHERE demo ORDER BY created_at`,
        ),
        db.query<{ id: string; name: string; handle: string; email: string; conversation_id: string; campaign: string }>(
          `SELECT cr.id, cr.name, cr.handle, cr.email, c.id AS conversation_id, camp.name AS campaign
           FROM creators cr JOIN LATERAL (SELECT id, campaign_id FROM conversations WHERE creator_id = cr.id ORDER BY created_at DESC LIMIT 1) c ON true
           JOIN campaigns camp ON camp.id = c.campaign_id WHERE cr.demo ORDER BY cr.created_at`,
        ),
        db.query(
          `SELECT a.id, a.kind, a.proposal, a.status, a.decided_by, a.created_at, cr.id AS creator_id, cr.name, cr.handle
           FROM approvals a JOIN creators cr ON cr.id = a.creator_id WHERE cr.demo ORDER BY (a.status = 'pending') DESC, a.created_at DESC LIMIT 50`,
        ),
        db.query(
          `SELECT e.id, e.reason, e.status, e.created_at, cr.id AS creator_id, cr.name
           FROM escalations e JOIN conversations c ON c.id = e.conversation_id JOIN creators cr ON cr.id = c.creator_id
           WHERE cr.demo ORDER BY (e.status = 'open') DESC, e.created_at DESC LIMIT 50`,
        ),
        demoSpendToday(db),
        db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM voice_calls v JOIN conversations c ON c.id = v.conversation_id JOIN creators cr ON cr.id = c.creator_id
           WHERE cr.demo AND v.created_at > now() - interval '24 hours' AND v.status <> 'failed'`,
        ),
      ]);
      const cards = await Promise.all(
        creators.rows.map(async (creator) => {
          const facts = await creatorFacts(db, creator.id);
          return { ...creator, email: mask(creator.email), facts, health: creatorHealth(facts), lifecycle: await lifecycleCard(db, creator.id) };
        }),
      );
      return {
        campaigns: campaigns.rows,
        creators: cards,
        approvals: approvals.rows,
        escalations: escalations.rows,
        limits: { spentTodayUsd: Number(spend.toFixed(3)), dailyBudgetUsd, callsToday: calls.rows[0]?.n ?? 0, maxCallsPerDay },
      };
    });

    app.get("/demo/creators/:id", async (request, reply) => {
      const { id } = Id.parse(request.params);
      if (!(await demoCreator(id))) return reply.code(404).send({ error: "Not found" });
      const [card, lifecycle, conversation, deals, calls] = await Promise.all([
        creatorCard(db, id),
        lifecycleCard(db, id),
        db.query<{ id: string; campaign: string }>("SELECT c.id, camp.name AS campaign FROM conversations c JOIN campaigns camp ON camp.id = c.campaign_id WHERE c.creator_id = $1 ORDER BY c.created_at DESC LIMIT 1", [id]),
        db.query("SELECT id, campaign_name, status, fee_gbp, commission_pct, sales, post_url, discount_code FROM creator_deals WHERE creator_id = $1 ORDER BY created_at DESC", [id]),
        db.query(
          `SELECT v.id, v.status, v.ended_reason, v.transcript, v.purpose, v.created_at FROM voice_calls v JOIN conversations c ON c.id = v.conversation_id
           WHERE c.creator_id = $1 ORDER BY v.created_at DESC LIMIT 10`,
          [id],
        ),
      ]);
      if (!card) return reply.code(404).send({ error: "Not found" });
      const pending = await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM inbound_messages WHERE conversation_id = $1 AND status IN ('pending','processing')",
        [conversation.rows[0]?.id],
      );
      return { ...card, email: mask(card.email), lifecycle, conversation: conversation.rows[0] ?? null, deals: deals.rows, calls: calls.rows, agentWriting: (pending.rows[0]?.n ?? 0) > 0 };
    });

    app.get("/demo/log", async () => {
      const { rows } = await db.query(
        `SELECT e.id, e.at, e.type, e.data, cr.name AS creator FROM events e
         LEFT JOIN conversations c ON c.id = e.conversation_id LEFT JOIN creators cr ON cr.id = coalesce(c.creator_id, (e.data->>'creatorId')::uuid)
         WHERE cr.demo AND e.type NOT IN ('router_attempt_failed') ORDER BY e.id DESC LIMIT 150`,
      );
      return { events: rows };
    });

    app.post("/demo/campaigns", async (request, reply) => {
      if (limit(request, reply, "campaign", 5, 3_600_000)) return;
      const body = CampaignBody.parse(request.body);
      if (((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM campaigns WHERE demo")).rows[0]?.n ?? 0) >= MAX_CAMPAIGNS) {
        return reply.code(409).send({ error: "The demo has as many campaigns as it can hold. Reset it to start again." });
      }
      return reply.code(201).send({ id: await createDemoCampaign(db, body) });
    });

    app.post("/demo/creators", async (request, reply) => {
      if (limit(request, reply, "creator", 10, 3_600_000)) return;
      const body = CreatorBody.parse(request.body);
      if (body.email && !isAllowedRecipient(allowedRecipients, body.email)) {
        return reply.code(400).send({ error: "Real email only works with the demo's test mailbox. Leave it blank to use the in-app inbox." });
      }
      if (((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM creators WHERE demo")).rows[0]?.n ?? 0) >= MAX_CREATORS) {
        return reply.code(409).send({ error: "The demo has as many creators as it can hold. Reset it to start again." });
      }
      if (!(await db.query("SELECT 1 FROM campaigns WHERE id = $1 AND demo", [body.campaignId])).rowCount) return reply.code(404).send({ error: "Not a demo campaign" });
      return reply.code(201).send(await addDemoCreator(db, { ...body, email: body.email ?? null }));
    });

    // The visitor writes as the creator, and the reply comes through the same worker and guard as real email.
    app.post("/demo/conversations/:id/messages", async (request, reply) => {
      const { id } = Id.parse(request.params);
      if (limit(request, reply, "message", 6, 60_000)) return;
      if (!(await isDemoConversation(db, id))) return reply.code(404).send({ error: "Not found" });
      if (await overBudget(reply)) return;
      const { body } = MessageBody.parse(request.body);
      const result = await receiveInbound(db, { conversationId: id, externalId: `demo-${id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, body });
      deps.wake?.();
      return reply.code(202).send(result);
    });

    app.post("/demo/deals/:id/post", async (request, reply) => {
      const { id } = Id.parse(request.params);
      if (limit(request, reply, "deal", 30, 60_000)) return;
      if (!(await demoDeal(id))) return reply.code(404).send({ error: "Not found" });
      const { rows } = await db.query<{ sales: number | null }>("SELECT sales FROM creator_deals WHERE id = $1", [id]);
      const saved = await recordPerformance(db, id, { salesTotal: rows[0]?.sales ?? 0, postUrl: `https://instagram.com/p/demo-${id.slice(0, 8)}`, source: "seeded" });
      return saved ? { saved } : reply.code(409).send({ error: "Only an agreed deal can be posted" });
    });

    app.post("/demo/deals/:id/sales", async (request, reply) => {
      const { id } = Id.parse(request.params);
      if (limit(request, reply, "deal", 30, 60_000)) return;
      if (!(await demoDeal(id))) return reply.code(404).send({ error: "Not found" });
      const { add } = SalesBody.parse(request.body);
      const { rows } = await db.query<{ sales: number | null; posted_at: Date | null }>("SELECT sales, posted_at FROM creator_deals WHERE id = $1", [id]);
      if (!rows[0]?.posted_at) return reply.code(409).send({ error: "Post the content first" });
      const saved = await recordPerformance(db, id, { salesTotal: (rows[0].sales ?? 0) + add, source: "seeded" });
      return saved ? { saved } : reply.code(409).send({ error: "Only an agreed deal has sales" });
    });

    app.post("/demo/deals/:id/complete", async (request, reply) => {
      const { id } = Id.parse(request.params);
      if (!(await demoDeal(id))) return reply.code(404).send({ error: "Not found" });
      const updated = await db.query<{ conversation_id: string | null }>(
        "UPDATE creator_deals SET status = 'completed', completed_at = now(), paid_gbp = fee_gbp, posts = coalesce(posts, 2) WHERE id = $1 AND status = 'agreed' AND posted_at IS NOT NULL RETURNING conversation_id",
        [id],
      );
      if (!updated.rowCount) return reply.code(409).send({ error: "Only a live deal can be completed" });
      await recordEvent(db, { type: "deal_completed", conversationId: updated.rows[0]?.conversation_id ?? null, data: { dealId: id, source: "seeded" } });
      return { saved: true };
    });

    app.post("/demo/creators/:id/contact", async (request, reply) => {
      const { id } = Id.parse(request.params);
      if (limit(request, reply, "contact", 10, 3_600_000)) return;
      if (!(await demoCreator(id))) return reply.code(404).send({ error: "Not found" });
      const body = ContactBody.parse(request.body);
      if (body.callConsent && !body.phone) return reply.code(400).send({ error: "Add a number to agree to calls" });
      if (body.phone && !allowedPrefixes.some((prefix) => body.phone?.startsWith(prefix))) {
        return reply.code(400).send({ error: `Calls only go to numbers starting ${allowedPrefixes.join(", ")}` });
      }
      await setContact(db, id, { ...(body.phone ? { phone: body.phone } : {}), ...(body.callConsent !== undefined ? { callConsent: body.callConsent } : {}), ...(body.optedOut !== undefined ? { optedOut: body.optedOut } : {}) }, "Set in the demo");
      return { saved: true };
    });

    app.post("/demo/skip", async (request, reply) => {
      if (limit(request, reply, "skip", 20, 600_000)) return;
      const { days } = SkipBody.parse(request.body);
      await demoTravel(db, days * 24);
      await planLifecycle(db);
      return { skippedDays: days };
    });

    app.post("/demo/run", async (request, reply) => {
      if (limit(request, reply, "run", 10, 60_000)) return;
      if (await overBudget(reply)) return;
      const planned = await planLifecycle(db);
      let ran = 0;
      while (ran < 10 && (await runNextAction(db, router))) ran += 1;
      deps.wake?.();
      return { ...planned, ran };
    });

    app.post("/demo/approvals/:id", async (request, reply) => {
      const { id } = Id.parse(request.params);
      const owned = await db.query("SELECT 1 FROM approvals a JOIN creators c ON c.id = a.creator_id WHERE a.id = $1 AND c.demo", [id]);
      if (!owned.rowCount) return reply.code(404).send({ error: "Not found" });
      const { decision } = DecisionBody.parse(request.body);
      if (!(await decideApproval(db, id, { approve: decision === "approve", by: "Demo admin" }))) return reply.code(409).send({ error: "Already decided" });
      return { saved: true };
    });

    app.post("/demo/escalations/:id/resolve", async (request, reply) => {
      const { id } = Id.parse(request.params);
      const updated = await db.query(
        `UPDATE escalations SET status = 'resolved' WHERE id = $1 AND status = 'open'
         AND conversation_id IN (SELECT c.id FROM conversations c JOIN creators cr ON cr.id = c.creator_id WHERE cr.demo)`,
        [id],
      );
      return updated.rowCount ? { saved: true } : reply.code(404).send({ error: "Not found, or already resolved" });
    });

    app.post("/demo/reset", async (request, reply) => {
      if (!limiter.allow("reset", 1, 120_000)) return reply.code(429).send({ error: "The demo was reset a moment ago. Try again in two minutes." });
      await resetDemo(db);
      await seedDemo(db);
      return { reset: true };
    });
  };
