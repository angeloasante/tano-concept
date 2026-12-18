import { guardedReply } from "../agent/pipeline.js";
import { CALL_GAP_MS, CONTACT_GAP_MS, CampaignRules, ambassadorProposal, median, nextCallWindow, planActions, stageOf, taskFor, tierFor, type ActionKind, type CreatorSnapshot, type DealSnapshot } from "../agent/lifecycle.js";
import { ConversationContextSchema, type ConversationContext } from "../agent/schemas.js";
import { withTransaction, type Db } from "../db/pool.js";
import { AllModelsUnavailableError, type ModelRouter } from "../llm/router.js";
import { demoSpendToday } from "./demo.js";
import { createConversation, loadConversation, recordEvent, requestCall, reserveOffer } from "./store.js";

export const DEFAULT_RULES: CampaignRules = {
  tiers: [{ tier: 1, commissionPct: 10, fromSales: 0 }, { tier: 2, commissionPct: 12, fromSales: 25 }],
  ambassador: { minDeals: 3, minSales: 150, retainerGBP: 400, postsPerMonth: 2 },
  trending: { minSales: 20, multiple: 3 },
};
const ACTION_LEASE_MS = 5 * 60_000;
const MAX_FAILURES = 3;
const BUSY_RETRY_MS = 10 * 60_000;
const HELD_RETRY_MS = 60_000;

type CreatorRow = { id: string; brand: string; handle: string; tier: number; phone: string | null; call_consent_at: Date | null; opted_out_at: Date | null; ambassador_at: Date | null; open_problems: number; proposed: boolean };
type DealRow = {
  id: string; creator_id: string; conversation_id: string | null; campaign_id: string | null; campaign_name: string; status: DealSnapshot["status"]; fee_gbp: string; sales: number | null;
  posted_at: Date | null; posts_due_at: Date | null; rules: unknown; discount_code: string | null; total_now: number | null; total_48h_ago: number | null; last_agent_at: Date | null; last_creator_at: Date | null;
};

const ms = (date: Date | null) => (date ? date.getTime() : null);
const parseRules = (rules: unknown) => CampaignRules.safeParse(rules).data ?? DEFAULT_RULES;

/** Everything the planner needs, read in a few queries. Fine at demo scale; real volume would page by creator. */
export async function loadSnapshots(db: Pick<Db, "query">, creatorId: string | null = null): Promise<(CreatorSnapshot & { brand: string; handle: string })[]> {
  const [creators, deals, campaigns] = await Promise.all([
    db.query<CreatorRow>(
      `SELECT cr.id, cr.brand, cr.handle, cr.tier, cr.phone, cr.call_consent_at, cr.opted_out_at, cr.ambassador_at,
         (SELECT count(*)::int FROM escalations e JOIN conversations c ON c.id = e.conversation_id WHERE c.creator_id = cr.id AND e.status = 'open') AS open_problems,
         EXISTS (SELECT 1 FROM approvals a WHERE a.creator_id = cr.id AND a.kind = 'ambassador') AS proposed
       FROM creators cr WHERE $1::uuid IS NULL OR cr.id = $1`,
      [creatorId],
    ),
    db.query<DealRow>(
      `SELECT d.id, d.creator_id, d.conversation_id, c.campaign_id, d.campaign_name, d.status, d.fee_gbp, d.sales, d.posted_at, camp.posts_due_at, camp.rules, d.discount_code,
         (SELECT p.sales_total FROM deal_performance p WHERE p.deal_id = d.id ORDER BY p.at DESC LIMIT 1) AS total_now,
         (SELECT p.sales_total FROM deal_performance p WHERE p.deal_id = d.id AND p.at <= now() - interval '48 hours' ORDER BY p.at DESC LIMIT 1) AS total_48h_ago,
         (SELECT max(o.created_at) FROM outbound_messages o WHERE o.conversation_id = d.conversation_id) AS last_agent_at,
         (SELECT max(i.received_at) FROM inbound_messages i WHERE i.conversation_id = d.conversation_id AND i.source = 'email') AS last_creator_at
       FROM creator_deals d LEFT JOIN conversations c ON c.id = d.conversation_id LEFT JOIN campaigns camp ON camp.id = c.campaign_id
       WHERE $1::uuid IS NULL OR d.creator_id = $1`,
      [creatorId],
    ),
    db.query<{ id: string; brand: string; name: string }>("SELECT id, brand, name FROM campaigns WHERE open AND brief IS NOT NULL"),
  ]);
  const inCampaign = new Map<string, Set<string>>();
  const joined = await db.query<{ creator_id: string; campaign_id: string }>("SELECT DISTINCT creator_id, campaign_id FROM conversations WHERE $1::uuid IS NULL OR creator_id = $1", [creatorId]);
  for (const row of joined.rows) inCampaign.set(row.creator_id, (inCampaign.get(row.creator_id) ?? new Set()).add(row.campaign_id));

  const gain = (deal: DealRow) => (deal.posted_at && deal.status !== "completed" && deal.total_now !== null ? deal.total_now - (deal.total_48h_ago ?? 0) : null);
  // The typical creator on the same campaign, so "trending" means better than their peers, not just busy.
  const byCampaign = new Map<string, { id: string; value: number }[]>();
  for (const deal of deals.rows) {
    const value = gain(deal);
    if (deal.campaign_id && value !== null) byCampaign.set(deal.campaign_id, [...(byCampaign.get(deal.campaign_id) ?? []), { id: deal.id, value }]);
  }
  const peers = (deal: DealRow) => {
    const others = (deal.campaign_id ? byCampaign.get(deal.campaign_id) ?? [] : []).filter((other) => other.id !== deal.id);
    return others.length > 0 ? median(others.map((other) => other.value)) : null;
  };
  return creators.rows.map((creator) => ({
    id: creator.id,
    brand: creator.brand,
    handle: creator.handle,
    tier: creator.tier,
    canCall: Boolean(creator.phone && creator.call_consent_at),
    optedOut: creator.opted_out_at !== null,
    ambassador: creator.ambassador_at !== null,
    openProblems: creator.open_problems,
    hasPendingApproval: creator.proposed,
    openCampaigns: campaigns.rows.filter((c) => c.brand.toLowerCase() === creator.brand.toLowerCase() && !inCampaign.get(creator.id)?.has(c.id)).map((c) => ({ id: c.id, name: c.name })),
    deals: deals.rows
      .filter((deal) => deal.creator_id === creator.id)
      .map((deal) => ({
        id: deal.id,
        conversationId: deal.conversation_id,
        campaignId: deal.campaign_id,
        campaignName: deal.campaign_name,
        status: deal.status,
        feeGBP: Number(deal.fee_gbp),
        sales: deal.sales ?? 0,
        postedAt: ms(deal.posted_at),
        postsDueAt: ms(deal.posts_due_at),
        sales48h: gain(deal),
        campaignMedian48h: peers(deal),
        rules: parseRules(deal.rules),
        lastAgentAt: ms(deal.last_agent_at),
        lastCreatorAt: ms(deal.last_creator_at),
      })),
  }));
}

const codeFor = (handle: string, pct: number) => `${handle.replace(/[^a-z0-9]/gi, "").toUpperCase().slice(0, 12)}${Math.round(pct)}`;

/**
 * Turns records into scheduled actions. Safe to run as often as you like: every action has a key,
 * and a key that exists already is skipped.
 */
export async function planLifecycle(db: Db): Promise<{ scheduled: number; proposals: number; tierUps: number }> {
  const now = (await db.query<{ now: Date }>("SELECT now()")).rows[0]?.now.getTime() ?? Date.now();
  let scheduled = 0;
  let proposals = 0;
  let tierUps = 0;
  const failures: unknown[] = [];
  for (const creator of await loadSnapshots(db)) {
    if (creator.optedOut) continue;
    try {
    const rules = creator.deals.at(-1)?.rules ?? DEFAULT_RULES;

    for (const deal of creator.deals.filter((d) => d.status === "agreed")) {
      const pct = tierFor(rules, creator.deals.reduce((sum, d) => sum + d.sales, 0)).commissionPct;
      await db.query("UPDATE creator_deals SET discount_code = $2 WHERE id = $1 AND discount_code IS NULL", [deal.id, codeFor(creator.handle, pct)]);
    }

    const planned = planActions(creator, now);
    for (const action of planned) {
      const inserted = await db.query(
        `INSERT INTO scheduled_actions (creator_id, conversation_id, kind, channel, dedupe_key, due_at, reason, data)
         VALUES ($1, $2, $3, $4, $5, to_timestamp($6 / 1000.0), $7, $8) ON CONFLICT (dedupe_key) DO NOTHING`,
        [creator.id, action.conversationId, action.kind, action.channel, action.dedupeKey, action.dueAt, action.reason, JSON.stringify(action.data)],
      );
      scheduled += inserted.rowCount ?? 0;
    }

    // A higher tier applies to their live deals at once, and they hear about it in the next message.
    const sales = creator.deals.reduce((sum, deal) => sum + deal.sales, 0);
    const earned = tierFor(rules, sales);
    if (earned.tier > creator.tier) {
      const previous = rules.tiers.find((t) => t.tier === creator.tier) ?? rules.tiers[0];
      const tier = { from: previous?.commissionPct ?? 0, to: earned.commissionPct, fromSales: earned.fromSales };
      await withTransaction(db, async (client) => {
        await client.query("UPDATE creators SET tier = $2 WHERE id = $1", [creator.id, earned.tier]);
        await client.query("UPDATE creator_deals SET commission_pct = $2 WHERE creator_id = $1 AND status = 'agreed'", [creator.id, earned.commissionPct]);
        const joined = await client.query(
          "UPDATE scheduled_actions SET data = data || jsonb_build_object('tier', $2::jsonb) WHERE creator_id = $1 AND kind = 'trending' AND status = 'pending'",
          [creator.id, JSON.stringify(tier)],
        );
        if (!joined.rowCount) {
          const live = creator.deals.find((d) => d.status === "agreed" && d.conversationId) ?? creator.deals.find((d) => d.conversationId);
          await client.query(
            `INSERT INTO scheduled_actions (creator_id, conversation_id, kind, channel, dedupe_key, due_at, reason, data)
             VALUES ($1, $2, 'tier_up', $3, $4, now(), $5, $6) ON CONFLICT (dedupe_key) DO NOTHING`,
            [creator.id, live?.conversationId ?? null, creator.canCall ? "call" : "email", `tier:${creator.id}:${earned.tier}`, `Passed ${earned.fromSales} sales, so commission rises to ${earned.commissionPct}%`, JSON.stringify({ tier })],
          );
        }
        await recordEvent(client, { type: "tier_raised", data: { creatorId: creator.id, tier: earned.tier, commissionPct: earned.commissionPct } });
      });
      tierUps += 1;
    }

    const proposal = ambassadorProposal(creator);
    if (proposal) {
      const inserted = await db.query("INSERT INTO approvals (creator_id, kind, proposal) VALUES ($1, 'ambassador', $2) ON CONFLICT (creator_id, kind) DO NOTHING", [creator.id, JSON.stringify(proposal)]);
      if (inserted.rowCount) {
        proposals += 1;
        await recordEvent(db, { type: "approval_requested", data: { creatorId: creator.id, kind: "ambassador", proposal } });
      }
    }
    } catch (err) {
      // One creator's bad data must not stop the agent for everyone else.
      failures.push(err);
      await recordEvent(db, { type: "plan_failed", data: { creatorId: creator.id, error: String(err).slice(0, 500) } });
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, `Planning failed for ${failures.length} creator(s)`);
  return { scheduled, proposals, tierUps };
}

type ClaimedAction = { id: string; creator_id: string; conversation_id: string | null; kind: ActionKind; channel: "email" | "call"; dedupe_key: string; reason: string; data: Record<string, unknown>; failures: number; created_at: Date };

async function finish(db: Pick<Db, "query">, action: ClaimedAction, status: "done" | "cancelled" | "escalated" | "failed", outcome: string, extra: { channel?: string; conversationId?: string | null; costUsd?: number } = {}) {
  await db.query("UPDATE scheduled_actions SET status = $2, outcome = $3, done_at = now(), lease_until = NULL, channel = coalesce($4, channel), conversation_id = coalesce($5, conversation_id) WHERE id = $1", [
    action.id, status, outcome, extra.channel ?? null, extra.conversationId ?? null,
  ]);
  await recordEvent(db, { type: `action_${status}`, conversationId: extra.conversationId ?? action.conversation_id, data: { actionId: action.id, kind: action.kind, outcome, ...(extra.costUsd !== undefined ? { costUsd: extra.costUsd } : {}) } });
}

const postpone = (db: Pick<Db, "query">, action: ClaimedAction, until: Date, why: string) =>
  db.query("UPDATE scheduled_actions SET status = 'pending', due_at = $2, lease_until = NULL, outcome = $3 WHERE id = $1", [action.id, until, `Waiting: ${why}`]);

/** Says why an action no longer makes sense, checked just before acting rather than when planned. */
async function stale(db: Pick<Db, "query">, action: ClaimedAction): Promise<string | null> {
  const dealId = typeof action.data.dealId === "string" ? action.data.dealId : null;
  const deal = dealId ? (await db.query<{ status: string; posted_at: Date | null }>("SELECT status, posted_at FROM creator_deals WHERE id = $1", [dealId])).rows[0] : undefined;
  if (action.kind === "deadline_reminder" && (deal?.status !== "agreed" || deal.posted_at)) return "The post went live, or the deal changed";
  if (action.kind === "post_live" && dealId) {
    // Good news about the same post says thank you too, and one message beats two.
    const covered = await db.query("SELECT 1 FROM scheduled_actions WHERE kind = 'trending' AND data->>'dealId' = $1 AND status IN ('pending','running','done') LIMIT 1", [dealId]);
    if (covered.rowCount) return "Covered by the message about the post trending";
  }
  if (action.kind === "follow_up" || action.kind === "close_out") {
    if (deal?.status !== "offered") return "The offer was answered";
    const replied = await db.query("SELECT 1 FROM inbound_messages WHERE conversation_id = $1 AND source = 'email' AND received_at > $2 LIMIT 1", [action.conversation_id, action.created_at]);
    if (replied.rowCount) return "The creator replied";
  }
  return null;
}

async function demoOverBudget(db: Pick<Db, "query">, creatorId: string): Promise<boolean> {
  const demo = await db.query("SELECT 1 FROM creators WHERE id = $1 AND demo", [creatorId]);
  if (!demo.rowCount) return false;
  return (await demoSpendToday(db)) >= Number(process.env.DEMO_DAILY_BUDGET_USD ?? 5);
}

export type RunnerOptions = {
  /** Only used for calling hours, so a simulation can say what time it is. */
  clock?: () => Date;
};

/** Does at most one due action. Returns false if none was ready. */
export async function runNextAction(db: Db, router: ModelRouter, options: RunnerOptions = {}): Promise<boolean> {
  const clock = options.clock ?? (() => new Date());
  const claimed = await db.query<ClaimedAction>(
    `UPDATE scheduled_actions SET status = 'running', lease_until = now() + ($1 * interval '1 millisecond')
     WHERE id = (
       SELECT id FROM scheduled_actions
       WHERE (status = 'pending' AND due_at <= now()) OR (status = 'running' AND lease_until < now())
       ORDER BY due_at FOR UPDATE SKIP LOCKED LIMIT 1
     )
     RETURNING id, creator_id, conversation_id, kind, channel, dedupe_key, reason, data, failures, created_at`,
    [ACTION_LEASE_MS],
  );
  const action = claimed.rows[0];
  if (!action) return false;

  try {
    const creator = (await db.query<{ email: string | null; name: string; brand: string; phone: string | null; call_consent_at: Date | null; opted_out_at: Date | null }>(
      `SELECT cr.email, cr.name, cr.brand, cr.phone, cr.call_consent_at, cr.opted_out_at FROM creators cr WHERE cr.id = $1`,
      [action.creator_id],
    )).rows[0];
    if (!creator || creator.opted_out_at) {
      await finish(db, action, "cancelled", "The creator asked not to be contacted");
      return true;
    }
    // The public demo has a daily model budget, and its creators wait for the next day once it's spent.
    if (await demoOverBudget(db, action.creator_id)) {
      await postpone(db, action, new Date(Date.now() + 3_600_000), "the demo's model budget for today is used up");
      return true;
    }
    const why = await stale(db, action);
    if (why) {
      await finish(db, action, "cancelled", why);
      return true;
    }

    // One message the agent starts per week, whatever the channel. A person approved the
    // ambassador offer, and a fallback is the same message by email after an unanswered call.
    const exempt = action.kind === "ambassador_offer" || action.data.fallback === true;
    const last = await db.query<{ email_at: Date | null; call_at: Date | null }>(
      `SELECT max(done_at) FILTER (WHERE channel IN ('email','call')) AS email_at, max(done_at) FILTER (WHERE channel = 'call') AS call_at
       FROM scheduled_actions WHERE creator_id = $1 AND status = 'done' AND NOT (data ? 'fallback')`,
      [action.creator_id],
    );
    const lastAt = last.rows[0]?.email_at;
    const dbNow = (await db.query<{ now: Date }>("SELECT now()")).rows[0]?.now as Date;
    if (!exempt && lastAt && dbNow.getTime() - lastAt.getTime() < CONTACT_GAP_MS) {
      await postpone(db, action, new Date(lastAt.getTime() + CONTACT_GAP_MS), "one message a week at most");
      return true;
    }

    let channel = action.channel;
    const recentCall = last.rows[0]?.call_at;
    if (channel === "call" && (!creator.phone || !creator.call_consent_at || (recentCall && dbNow.getTime() - recentCall.getTime() < CALL_GAP_MS))) channel = "email";
    if (channel === "call") {
      const wall = clock();
      const window = nextCallWindow(wall);
      if (window.getTime() !== wall.getTime()) {
        await postpone(db, action, new Date(dbNow.getTime() + (window.getTime() - wall.getTime())), "outside calling hours");
        return true;
      }
    }

    const conversationId = action.conversation_id ?? (await rebookConversation(db, action));
    if (!conversationId) {
      await finish(db, action, "cancelled", "There's no conversation to write in");
      return true;
    }
    const state = await loadConversation(db, conversationId, null);
    const tier = (action.data.tier as { from: number; to: number; fromSales: number } | undefined) ?? null;
    const dealId = typeof action.data.dealId === "string" ? action.data.dealId : null;
    const code = dealId ? (await db.query<{ discount_code: string | null }>("SELECT discount_code FROM creator_deals WHERE id = $1", [dealId])).rows[0]?.discount_code ?? null : null;
    const task = taskFor({ kind: action.kind, creatorName: state.context.creator.name, brand: state.context.brand, campaignName: state.context.campaign.name, deliverables: state.context.campaign.deliverables, data: action.data, tier, code });

    if (channel === "call") {
      const callId = await requestCall(db, conversationId, creator.phone as string, true, { actionId: action.id, purpose: { kind: action.kind, ...task } });
      if (!callId) {
        await postpone(db, action, new Date(dbNow.getTime() + BUSY_RETRY_MS), "a call is already in progress");
        return true;
      }
      await finish(db, action, "done", `Call placed`, { channel: "call", conversationId });
      return true;
    }

    const context: ConversationContext = { ...state.context, campaign: { ...state.context.campaign, facts: [...state.context.campaign.facts, ...task.facts] } };
    const thread = [...state.thread, { role: "task" as const, body: task.task }];
    const result = await guardedReply(router, { context, thread, pinnedModel: state.pinnedModel });
    const fresh = !state.thread.some((m) => m.role === "creator");
    await withTransaction(db, async (client) => {
      let outcome = result;
      if (outcome.outcome === "send" && outcome.offer.feeGBP !== null && !(await reserveOffer(client, conversationId, state.campaignId, outcome.offer.feeGBP))) {
        outcome = { ...outcome, outcome: "escalate", escalationReason: `The campaign budget cannot cover a £${outcome.offer.feeGBP} offer.` };
      }
      if (outcome.outcome === "send") {
        await client.query("INSERT INTO outbound_messages (conversation_id, action_id, body, kind, model, subject) VALUES ($1, $2, $3, 'reply', $4, $5)", [
          conversationId, action.id, outcome.reply, outcome.model, fresh ? `${context.brand} x ${context.creator.name}: ${context.campaign.name}` : null,
        ]);
        await finish(client, action, "done", "Email queued", { channel: "email", conversationId, costUsd: outcome.costUsd });
      } else {
        // Nothing goes to the creator. A person sees what the agent wanted to do and why it stopped.
        await client.query("INSERT INTO escalations (conversation_id, action_id, reason) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [conversationId, action.id, `The agent stopped before contacting them (${action.kind}): ${outcome.escalationReason}`]);
        await finish(client, action, "escalated", outcome.escalationReason ?? "Escalated", { channel: "email", conversationId, costUsd: outcome.costUsd });
      }
      for (const attempt of outcome.attempts) {
        for (const violation of attempt.violations) {
          await recordEvent(client, { type: "guardrail_blocked", conversationId, data: { actionId: action.id, model: attempt.model, rule: violation.rule, source: violation.source, detail: violation.detail, draft: attempt.draft.reply } });
        }
      }
    });
    return true;
  } catch (err) {
    if (err instanceof AllModelsUnavailableError) {
      await postpone(db, action, new Date(Date.now() + HELD_RETRY_MS), "no model available");
      return true;
    }
    const failures = action.failures + 1;
    if (failures >= MAX_FAILURES) {
      await finish(db, action, "failed", String(err).slice(0, 500));
    } else {
      await db.query("UPDATE scheduled_actions SET status = 'pending', failures = $2, due_at = now() + interval '1 minute', lease_until = NULL, outcome = $3 WHERE id = $1", [action.id, failures, String(err).slice(0, 500)]);
    }
    return true;
  }
}

/** A past creator invited to a new campaign gets a new conversation, made once even if this runs twice. */
async function rebookConversation(db: Db, action: ClaimedAction): Promise<string | null> {
  const campaignId = typeof action.data.campaignId === "string" ? action.data.campaignId : null;
  if (!campaignId) return null;
  const existing = await db.query<{ id: string; sent: boolean }>(
    "SELECT c.id, EXISTS (SELECT 1 FROM outbound_messages o WHERE o.conversation_id = c.id) AS sent FROM conversations c WHERE c.creator_id = $1 AND c.campaign_id = $2 LIMIT 1",
    [action.creator_id, campaignId],
  );
  const found = existing.rows[0];
  if (found) return found.sent ? null : found.id;
  const source = await db.query<{ context: unknown; email: string; brief: { campaign: ConversationContext["campaign"]; maxFeeGBP?: number } }>(
    `SELECT c.context, cr.email, camp.brief FROM conversations c JOIN creators cr ON cr.id = c.creator_id, campaigns camp
     WHERE c.creator_id = $1 AND camp.id = $2 ORDER BY c.created_at DESC LIMIT 1`,
    [action.creator_id, campaignId],
  );
  const row = source.rows[0];
  if (!row?.brief) return null;
  const base = ConversationContextSchema.parse(row.context);
  const context: ConversationContext = {
    ...base,
    campaign: row.brief.campaign,
    policy: { ...base.policy, maxFeeGBP: row.brief.maxFeeGBP ?? base.policy.maxFeeGBP },
    history: [],
    alreadyOfferedGBP: 0,
    handoff: { ...base.handoff, currentBooking: null },
  };
  const id = await createConversation(db, { campaignId, creatorEmail: row.email, context });
  await db.query("UPDATE scheduled_actions SET conversation_id = $2 WHERE id = $1", [action.id, id]);
  return id;
}

/** A daily figure from a sales feed. The first one with a link marks the post as live. */
export async function recordPerformance(db: Db, dealId: string, input: { salesTotal: number; views?: number | null; postUrl?: string | null; source: "feed" | "operator" | "seeded" }): Promise<boolean> {
  return withTransaction(db, async (client) => {
    const updated = await client.query<{ conversation_id: string | null }>(
      `UPDATE creator_deals SET sales = $2, post_url = coalesce(post_url, $3), posted_at = CASE WHEN posted_at IS NULL AND $3::text IS NOT NULL THEN now() ELSE posted_at END
       WHERE id = $1 AND status IN ('agreed','completed') RETURNING conversation_id`,
      [dealId, input.salesTotal, input.postUrl ?? null],
    );
    const row = updated.rows[0];
    if (!row) return false;
    await client.query("INSERT INTO deal_performance (deal_id, views, sales_total, source) VALUES ($1, $2, $3, $4)", [dealId, input.views ?? null, input.salesTotal, input.source]);
    await recordEvent(client, { type: "performance_recorded", conversationId: row.conversation_id, data: { dealId, salesTotal: input.salesTotal, source: input.source } });
    return true;
  });
}

/** Opting out cancels everything waiting. Consent to calls needs a number, and is recorded with a time. */
export async function setContact(db: Db, creatorId: string, input: { phone?: string | null; callConsent?: boolean; optedOut?: boolean }, why: string): Promise<boolean> {
  return withTransaction(db, async (client) => {
    const updated = await client.query(
      `UPDATE creators SET
         phone = CASE WHEN $2::boolean THEN $3 ELSE phone END,
         call_consent_at = CASE WHEN $4::boolean IS NULL THEN call_consent_at WHEN $4 THEN coalesce(call_consent_at, now()) ELSE NULL END,
         opted_out_at = CASE WHEN $5::boolean IS NULL THEN opted_out_at WHEN $5 THEN coalesce(opted_out_at, now()) ELSE NULL END
       WHERE id = $1`,
      [creatorId, input.phone !== undefined, input.phone ?? null, input.callConsent ?? null, input.optedOut ?? null],
    );
    if (!updated.rowCount) return false;
    if (input.optedOut) {
      await client.query("UPDATE scheduled_actions SET status = 'cancelled', outcome = 'The creator asked not to be contacted', done_at = now() WHERE creator_id = $1 AND status IN ('pending','running')", [creatorId]);
    }
    await recordEvent(client, { type: "contact_changed", data: { creatorId, ...input, phone: input.phone ? "set" : input.phone, why } });
    return true;
  });
}

/** Approving schedules the offer. Nothing reaches the creator until a person says yes. */
export async function decideApproval(db: Db, approvalId: string, input: { approve: boolean; by: string }): Promise<boolean> {
  return withTransaction(db, async (client) => {
    const decided = await client.query<{ creator_id: string; proposal: Record<string, unknown> }>(
      "UPDATE approvals SET status = $2, decided_by = $3, decided_at = now() WHERE id = $1 AND status = 'pending' RETURNING creator_id, proposal",
      [approvalId, input.approve ? "approved" : "declined", input.by],
    );
    const row = decided.rows[0];
    if (!row) return false;
    if (input.approve) {
      const latest = await client.query<{ id: string }>("SELECT id FROM conversations WHERE creator_id = $1 ORDER BY created_at DESC LIMIT 1", [row.creator_id]);
      await client.query(
        `INSERT INTO scheduled_actions (creator_id, conversation_id, kind, channel, dedupe_key, due_at, reason, data)
         VALUES ($1, $2, 'ambassador_offer', 'email', $3, now(), $4, $5) ON CONFLICT (dedupe_key) DO NOTHING`,
        [row.creator_id, latest.rows[0]?.id ?? null, `ambassador:${row.creator_id}`, `Ambassador deal approved by ${input.by}`, JSON.stringify({ ...row.proposal, approvedBy: input.by })],
      );
      await client.query("UPDATE creators SET ambassador_at = now() WHERE id = $1", [row.creator_id]);
    }
    await recordEvent(client, { type: input.approve ? "approval_approved" : "approval_declined", data: { approvalId, creatorId: row.creator_id, by: input.by } });
    return true;
  });
}

export function runLifecycle(db: Db, router: ModelRouter, options: { planEveryMs: number; idleMs: number; onError: (err: unknown) => void; clock?: () => Date }): () => Promise<void> {
  let running = true;
  let lastPlan = 0;
  const loop = (async () => {
    while (running) {
      try {
        if (Date.now() - lastPlan >= options.planEveryMs) {
          lastPlan = Date.now();
          await planLifecycle(db);
        }
        if (!(await runNextAction(db, router, options.clock ? { clock: options.clock } : {}))) await new Promise((resolve) => setTimeout(resolve, options.idleMs));
      } catch (err) {
        options.onError(err);
        await new Promise((resolve) => setTimeout(resolve, options.idleMs));
      }
    }
  })();
  return async () => {
    running = false;
    await loop;
  };
}

const maskPhone = (phone: string | null) => (phone ? `${phone.slice(0, 3)}…${phone.slice(-3)}` : null);

/** What the card shows: where the creator is, what the agent will do next and why, and what it did. */
export async function lifecycleCard(db: Pick<Db, "query">, creatorId: string) {
  const [snapshot] = await loadSnapshots(db, creatorId);
  if (!snapshot) return null;
  const [creator, actions, approvals] = await Promise.all([
    db.query<{ tier: number; phone: string | null; call_consent_at: Date | null; opted_out_at: Date | null; ambassador_at: Date | null }>(
      "SELECT tier, phone, call_consent_at, opted_out_at, ambassador_at FROM creators WHERE id = $1",
      [creatorId],
    ),
    db.query<{ id: string; kind: string; channel: string; status: string; reason: string; outcome: string | null; due_at: Date; done_at: Date | null }>(
      "SELECT id, kind, channel, status, reason, outcome, due_at, done_at FROM scheduled_actions WHERE creator_id = $1 ORDER BY coalesce(done_at, due_at) DESC LIMIT 50",
      [creatorId],
    ),
    db.query("SELECT id, kind, proposal, status, decided_by, decided_at, created_at FROM approvals WHERE creator_id = $1 ORDER BY created_at DESC", [creatorId]),
  ]);
  const row = creator.rows[0];
  const rules = snapshot.deals.at(-1)?.rules ?? DEFAULT_RULES;
  const tier = rules.tiers.find((t) => t.tier === row?.tier) ?? rules.tiers[0];
  const next = rules.tiers.find((t) => t.tier === (row?.tier ?? 1) + 1) ?? null;
  const closedOut = actions.rows.some((a) => a.kind === "close_out" && a.status === "done");
  return {
    stage: stageOf({ optedOut: snapshot.optedOut, ambassador: snapshot.ambassador, closedOut, deals: snapshot.deals }),
    tier: { tier: row?.tier ?? 1, commissionPct: tier?.commissionPct ?? null, nextAtSales: next?.fromSales ?? null, nextCommissionPct: next?.commissionPct ?? null },
    sales: snapshot.deals.reduce((sum, deal) => sum + deal.sales, 0),
    contact: { phone: maskPhone(row?.phone ?? null), callConsentAt: row?.call_consent_at ?? null, optedOutAt: row?.opted_out_at ?? null },
    upcoming: actions.rows.filter((a) => a.status === "pending" || a.status === "running").sort((a, b) => a.due_at.getTime() - b.due_at.getTime()),
    history: actions.rows.filter((a) => a.status !== "pending" && a.status !== "running"),
    approvals: approvals.rows,
  };
}
