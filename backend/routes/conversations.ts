import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { creatorHealth } from "../agent/memory.js";
import { ConversationContextSchema } from "../agent/schemas.js";
import type { Db } from "../db/pool.js";
import type { FaultInjectingProvider } from "../llm/faults.js";
import type { ModelRouter } from "../llm/router.js";
import { CampaignRules } from "../agent/lifecycle.js";
import { decideApproval, lifecycleCard, planLifecycle, recordPerformance, runNextAction, setContact } from "../worker/lifecycle.js";
import { creatorCard, creatorFacts } from "../worker/memory.js";
import { createCampaign, updateCampaign, createConversation, receiveInbound, recordEvent, requestCall } from "../worker/store.js";

export type ApiDeps = {
  db: Db;
  router: ModelRouter;
  /** Only present when ENABLE_FAULT_INJECTION is on. */
  faults?: FaultInjectingProvider;
  apiKey: string;
};

const CampaignSettingsBody = z.object({
  rules: CampaignRules.optional(),
  postsDueAt: z.iso.datetime({ offset: true }).nullable().optional(),
  brief: z.object({ campaign: ConversationContextSchema.shape.campaign, maxFeeGBP: z.number().nonnegative().optional() }).optional(),
  open: z.boolean().optional(),
});
const CampaignBody = z.object({ brand: z.string().min(1), name: z.string().min(1), budgetGBP: z.number().nonnegative() }).extend(CampaignSettingsBody.shape);
const PerformanceBody = z.object({
  salesTotal: z.number().int().nonnegative(),
  views: z.number().int().nonnegative().optional(),
  postUrl: z.url().optional(),
  source: z.enum(["feed", "operator", "seeded"]),
});
const ContactBody = z
  .object({ phone: z.string().regex(/^\+[1-9]\d{7,14}$/).nullable().optional(), callConsent: z.boolean().optional(), optedOut: z.boolean().optional() })
  .refine((body) => body.callConsent !== true || body.phone !== null, "Consent to calls needs a number");
const ApprovalBody = z.object({ decision: z.enum(["approve", "decline"]), by: z.string().min(1).max(100) });
const ConversationBody = z.object({ campaignId: z.uuid(), creatorEmail: z.email(), context: ConversationContextSchema });
const InboundBody = z.object({ conversationId: z.uuid(), externalId: z.string().min(1), body: z.string().min(1).max(50_000) });
const IdParams = z.object({ id: z.uuid() });
const CreatorsQuery = z.object({ brand: z.string().min(1).optional() });
const DealParams = z.object({ id: z.uuid(), dealId: z.uuid() });
const ResultsBody = z.object({
  posts: z.number().int().nonnegative(),
  sales: z.number().int().nonnegative(),
  paidGBP: z.number().nonnegative(),
  source: z.enum(["operator", "seeded"]),
});
const CallBody = z.object({ to: z.string().regex(/^\+[1-9]\d{7,14}$/) });
const NotesBody = z.object({ notes: z.string().min(1).max(10_000) });
const EventsQuery = z.object({ after: z.coerce.number().int().nonnegative().default(0), limit: z.coerce.number().int().min(1).max(500).default(100) });
const FaultBody = z.object({
  model: z.string().optional(),
  gateway: z.enum(["gateway_down", "no_credits"]).nullable().optional(),
  fault: z.enum(["quota", "server_error", "timeout"]).nullable().optional(),
});

/** Compares hashes, so the time taken says nothing about how much of the key was right. */
function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

export const apiRoutes =
  (deps: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    const { db, router, faults, apiKey } = deps;

    app.addHook("onRequest", async (request, reply) => {
      if (!sameSecret(request.headers.authorization ?? "", `Bearer ${apiKey}`)) {
        await reply.code(401).send({ error: "Unauthorized" });
      }
    });

    app.setErrorHandler(async (err, request, reply) => {
      if (err instanceof z.ZodError) return reply.code(400).send({ error: "Invalid request", issues: err.issues });
      request.log.error(err);
      return reply.code(500).send({ error: "Internal error" });
    });

    app.post("/campaigns", async (request, reply) => {
      const id = await createCampaign(db, CampaignBody.parse(request.body));
      return reply.code(201).send({ id });
    });

    app.patch("/campaigns/:id", async (request, reply) => {
      const { id } = IdParams.parse(request.params);
      if (!(await updateCampaign(db, id, CampaignSettingsBody.parse(request.body)))) return reply.code(404).send({ error: "Not found" });
      return { saved: true };
    });

    // A sales feed calls this with running totals. Shopify or an affiliate platform would, in production.
    app.post("/deals/:id/performance", async (request, reply) => {
      const { id } = IdParams.parse(request.params);
      if (!(await recordPerformance(db, id, PerformanceBody.parse(request.body)))) return reply.code(404).send({ error: "No agreed or completed deal with that id" });
      return reply.code(201).send({ saved: true });
    });

    // For a person recording what a creator said elsewhere, such as "you can ring me" on a call.
    app.post("/creators/:id/contact", async (request, reply) => {
      const { id } = IdParams.parse(request.params);
      if (!(await setContact(db, id, ContactBody.parse(request.body), "Set by an operator"))) return reply.code(404).send({ error: "Not found" });
      return { saved: true };
    });

    app.get("/approvals", async () => {
      const { rows } = await db.query(
        `SELECT a.id, a.kind, a.proposal, a.status, a.created_at, cr.id AS creator_id, cr.name, cr.handle, cr.brand
         FROM approvals a JOIN creators cr ON cr.id = a.creator_id ORDER BY (a.status = 'pending') DESC, a.created_at DESC LIMIT 100`,
      );
      return { approvals: rows };
    });

    app.post("/approvals/:id", async (request, reply) => {
      const { id } = IdParams.parse(request.params);
      const { decision, by } = ApprovalBody.parse(request.body);
      if (!(await decideApproval(db, id, { approve: decision === "approve", by }))) return reply.code(409).send({ error: "Not pending, or not found" });
      return { saved: true };
    });

    // Runs the planner and any due actions now, instead of waiting for the next minute. For demos.
    app.post("/lifecycle/run", async () => {
      const planned = await planLifecycle(db);
      let ran = 0;
      while (ran < 20 && (await runNextAction(db, router))) ran += 1;
      return { ...planned, ran };
    });

    app.post("/conversations", async (request, reply) => {
      const id = await createConversation(db, ConversationBody.parse(request.body));
      return reply.code(201).send({ id });
    });

    app.post("/inbound", async (request, reply) => {
      const result = await receiveInbound(db, InboundBody.parse(request.body));
      return reply.code(result.created ? 202 : 200).send(result);
    });

    app.get("/conversations/:id", async (request, reply) => {
      const { id } = IdParams.parse(request.params);
      const conversation = await db.query(
        "SELECT id, campaign_id, creator_email, pinned_model, offer_gbp, created_at FROM conversations WHERE id = $1",
        [id],
      );
      if (conversation.rowCount === 0) return reply.code(404).send({ error: "Not found" });
      const [inbound, outbound, escalations, bookings, calls] = await Promise.all([
        db.query("SELECT id, subject, body, status, holds, failures, received_at FROM inbound_messages WHERE conversation_id = $1 ORDER BY received_at", [id]),
        db.query("SELECT id, inbound_id, body, kind, model, status, delivery_status, last_error, sent_at FROM outbound_messages WHERE conversation_id = $1 ORDER BY created_at", [id]),
        db.query("SELECT id, reason, status, created_at FROM escalations WHERE conversation_id = $1 ORDER BY created_at", [id]),
        db.query("SELECT id, human_name, slot_label, starts_at, brief, status, notes, notify_status, created_at FROM call_bookings WHERE conversation_id = $1 ORDER BY created_at", [id]),
        db.query("SELECT id, status, ended_reason, transcript, turns, audit, created_at, ended_at FROM voice_calls WHERE conversation_id = $1 ORDER BY created_at", [id]),
      ]);
      return { ...conversation.rows[0], inbound: inbound.rows, outbound: outbound.rows, escalations: escalations.rows, bookings: bookings.rows, calls: calls.rows };
    });

    // For an operator. It passes the same country and recipient checks as a call the agent asks for.
    app.post("/conversations/:id/calls", async (request, reply) => {
      const { id } = IdParams.parse(request.params);
      const { to } = CallBody.parse(request.body);
      const callId = await requestCall(db, id, to);
      if (!callId) return reply.code(409).send({ error: "This creator already has a call in progress" });
      return reply.code(202).send({ id: callId });
    });

    app.get("/creators", async (request) => {
      const { brand } = CreatorsQuery.parse(request.query);
      const { rows } = await db.query<{ id: string; brand: string; handle: string; name: string; email: string }>(
        "SELECT id, brand, handle, name, email FROM creators WHERE $1::text IS NULL OR lower(brand) = lower($1) ORDER BY brand, name LIMIT 100",
        [brand ?? null],
      );
      const creators = await Promise.all(rows.map(async (row) => {
        const facts = await creatorFacts(db, row.id);
        return { ...row, facts, health: creatorHealth(facts) };
      }));
      return { creators };
    });

    app.get("/creators/:id", async (request, reply) => {
      const { id } = IdParams.parse(request.params);
      const [card, lifecycle] = await Promise.all([creatorCard(db, id), lifecycleCard(db, id)]);
      if (!card) return reply.code(404).send({ error: "Not found" });
      return { ...card, lifecycle };
    });

    // Nothing here tracks posts or sales yet, so a person or a demo script supplies the results, and
    // the source column says which. A real feed from Shopify would write to the same place.
    app.post("/creators/:id/deals/:dealId/results", async (request, reply) => {
      const { id, dealId } = DealParams.parse(request.params);
      const body = ResultsBody.parse(request.body);
      const updated = await db.query<{ conversation_id: string | null }>(
        `UPDATE creator_deals SET status = 'completed', posts = $3, sales = $4, paid_gbp = $5, source = $6, completed_at = now(), agreed_at = coalesce(agreed_at, now())
         WHERE id = $1 AND creator_id = $2 AND status <> 'declined' RETURNING conversation_id`,
        [dealId, id, body.posts, body.sales, body.paidGBP, body.source],
      );
      const row = updated.rows[0];
      if (!row) return reply.code(404).send({ error: "No open deal with that id for this creator" });
      await recordEvent(db, { type: "deal_completed", conversationId: row.conversation_id, data: { dealId, source: body.source } });
      return { saved: true };
    });

    app.get("/bookings", async () => {
      const { rows } = await db.query(
        `SELECT b.id, b.conversation_id, c.creator_email, b.human_name, b.slot_label, b.starts_at, b.brief, b.notes, b.notify_status
         FROM call_bookings b JOIN conversations c ON c.id = b.conversation_id
         WHERE b.status = 'booked' ORDER BY b.created_at LIMIT 200`,
      );
      return { bookings: rows };
    });

    // What was said on the call goes into the creator's notes, so the agent knows it from then on.
    app.post("/bookings/:id/notes", async (request, reply) => {
      const { id } = IdParams.parse(request.params);
      const { notes } = NotesBody.parse(request.body);
      const updated = await db.query<{ conversation_id: string }>("UPDATE call_bookings SET notes = $2, notes_at = now() WHERE id = $1 RETURNING conversation_id", [id, notes]);
      const row = updated.rows[0];
      if (!row) return reply.code(404).send({ error: "Not found" });
      await recordEvent(db, { type: "call_notes_added", conversationId: row.conversation_id, data: { bookingId: id } });
      return { saved: true };
    });

    app.get("/escalations", async () => {
      const { rows } = await db.query("SELECT id, conversation_id, reason, status, created_at FROM escalations WHERE status = 'open' ORDER BY created_at LIMIT 200");
      return { escalations: rows };
    });

    app.get("/events", async (request) => {
      const { after, limit } = EventsQuery.parse(request.query);
      const { rows } = await db.query("SELECT id, at, type, conversation_id, data FROM events WHERE id > $1 ORDER BY id LIMIT $2", [after, limit]);
      return { events: rows };
    });

    app.get("/router/status", async () => ({ models: router.status(), faults: faults?.faults() ?? null }));

    if (faults) {
      app.post("/admin/faults", async (request) => {
        const body = FaultBody.parse(request.body);
        if (body.gateway !== undefined) faults.setGatewayFault(body.gateway);
        if (body.model) faults.setModelFault(body.model, body.fault ?? null);
        return faults.faults();
      });
    }
  };
