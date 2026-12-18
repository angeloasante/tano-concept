import type { ConversationContext } from "../agent/schemas.js";
import { withTransaction, type Db } from "../db/pool.js";
import { dan } from "../evals/cases/fixtures.js";
import { recordPerformance } from "./lifecycle.js";
import { createCampaign, createConversation, receiveInbound, recordDealOutcome, reserveOffer } from "./store.js";

/** An address on a reserved domain never reaches a mail server, so demo creators exist only in the app. */
export const DEMO_DOMAIN = "creators.demo.invalid";
export const isDemoAddress = (email: string) => email.toLowerCase().endsWith(`@${DEMO_DOMAIN}`);
export const DEMO_BRAND = "Petal & Post";

/**
 * Each table's demo rows. Time travel and resets go through this list, so nothing outside the
 * demo can be touched by a public route.
 */
const DEMO_CAMPAIGNS = "SELECT id FROM campaigns WHERE demo";
const DEMO_CONVERSATIONS = `SELECT id FROM conversations WHERE campaign_id IN (${DEMO_CAMPAIGNS})`;
const DEMO_CREATORS = "SELECT id FROM creators WHERE demo";
const SCOPES: Record<string, string> = {
  campaigns: `id IN (${DEMO_CAMPAIGNS})`,
  conversations: `id IN (${DEMO_CONVERSATIONS})`,
  inbound_messages: `conversation_id IN (${DEMO_CONVERSATIONS})`,
  outbound_messages: `conversation_id IN (${DEMO_CONVERSATIONS})`,
  escalations: `conversation_id IN (${DEMO_CONVERSATIONS})`,
  events: `conversation_id IN (${DEMO_CONVERSATIONS})`,
  call_bookings: `conversation_id IN (${DEMO_CONVERSATIONS})`,
  voice_calls: `conversation_id IN (${DEMO_CONVERSATIONS})`,
  creators: `id IN (${DEMO_CREATORS})`,
  creator_deals: `creator_id IN (${DEMO_CREATORS})`,
  deal_performance: `deal_id IN (SELECT id FROM creator_deals WHERE creator_id IN (${DEMO_CREATORS}))`,
  scheduled_actions: `creator_id IN (${DEMO_CREATORS})`,
  approvals: `creator_id IN (${DEMO_CREATORS})`,
};

/** Moves the demo's clock forward by pushing its timestamps back. Real conversations don't move. */
export async function demoTravel(db: Db, hours: number): Promise<void> {
  const columns = await db.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND data_type = 'timestamp with time zone' AND table_name = ANY($1)`,
    [Object.keys(SCOPES)],
  );
  const byTable = new Map<string, string[]>();
  for (const { table_name, column_name } of columns.rows) byTable.set(table_name, [...(byTable.get(table_name) ?? []), column_name]);
  await withTransaction(db, async (client) => {
    for (const [table, cols] of byTable) {
      const sets = cols.map((col) => `"${col}" = "${col}" - ($1 * interval '1 hour')`).join(", ");
      await client.query(`UPDATE ${table} SET ${sets} WHERE ${SCOPES[table]}`, [hours]);
    }
  });
}

/** Deletes every demo row, children first. */
export async function resetDemo(db: Db): Promise<void> {
  const order = ["deal_performance", "approvals", "events", "escalations", "outbound_messages", "voice_calls", "call_bookings", "scheduled_actions", "creator_deals", "inbound_messages", "conversations", "creators", "campaigns"];
  await withTransaction(db, async (client) => {
    // Collected first, because deleting conversations empties the subqueries the scopes rely on.
    const conversations = (await client.query<{ id: string }>(DEMO_CONVERSATIONS)).rows.map((r) => r.id);
    const creators = (await client.query<{ id: string }>(DEMO_CREATORS)).rows.map((r) => r.id);
    const campaigns = (await client.query<{ id: string }>(DEMO_CAMPAIGNS)).rows.map((r) => r.id);
    const fixed: Record<string, [string, string[]]> = {
      deal_performance: ["deal_id IN (SELECT id FROM creator_deals WHERE creator_id = ANY($1))", creators],
      approvals: ["creator_id = ANY($1)", creators],
      events: ["conversation_id = ANY($1)", conversations],
      escalations: ["conversation_id = ANY($1)", conversations],
      outbound_messages: ["conversation_id = ANY($1)", conversations],
      voice_calls: ["conversation_id = ANY($1)", conversations],
      call_bookings: ["conversation_id = ANY($1)", conversations],
      scheduled_actions: ["creator_id = ANY($1)", creators],
      creator_deals: ["creator_id = ANY($1)", creators],
      inbound_messages: ["conversation_id = ANY($1)", conversations],
      conversations: ["id = ANY($1)", conversations],
      creators: ["id = ANY($1) AND demo", creators],
      campaigns: ["id = ANY($1) AND demo", campaigns],
    };
    for (const table of order) {
      const [where, ids] = fixed[table] as [string, string[]];
      await client.query(`DELETE FROM ${table} WHERE ${where}`, [ids]);
    }
  });
}

/** What the demo has spent on models today, from the costs the worker and runner record. */
export async function demoSpendToday(db: Pick<Db, "query">): Promise<number> {
  const { rows } = await db.query<{ spent: number | null }>(
    `SELECT sum((data->>'costUsd')::numeric)::float AS spent FROM events
     WHERE at > now() - interval '24 hours' AND data ? 'costUsd' AND conversation_id IN (${DEMO_CONVERSATIONS})`,
  );
  return rows[0]?.spent ?? 0;
}

export async function isDemoConversation(db: Pick<Db, "query">, conversationId: string): Promise<boolean> {
  const { rowCount } = await db.query(`SELECT 1 FROM conversations c JOIN campaigns camp ON camp.id = c.campaign_id WHERE c.id = $1 AND camp.demo`, [conversationId]);
  return rowCount === 1;
}

export const demoContext = (campaign: ConversationContext["campaign"], maxFeeGBP: number, creator: { name: string; handle: string }): ConversationContext => ({
  ...dan,
  today: new Date().toISOString().slice(0, 10),
  brand: DEMO_BRAND,
  agentName: "Charlie",
  creator: { name: creator.name, handle: creator.handle, notes: [] },
  campaign,
  policy: { ...dan.policy, maxFeeGBP },
  history: [],
  alreadyOfferedGBP: 0,
  confidential: [],
  handoff: { humanName: "Kieran", slots: [], aiCallEnabled: true },
});

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 20) || "creator";

/** A demo creator joins a demo campaign. Without a real allowed address, they get an in-app one. */
export async function addDemoCreator(db: Db, input: { campaignId: string; name: string; handle: string; email?: string | null }): Promise<{ creatorId: string; conversationId: string }> {
  const campaign = await db.query<{ name: string; brief: { campaign: ConversationContext["campaign"]; maxFeeGBP?: number } | null }>("SELECT name, brief FROM campaigns WHERE id = $1 AND demo", [input.campaignId]);
  const row = campaign.rows[0];
  if (!row?.brief) throw new Error("Not a demo campaign");
  const email = input.email ?? `${slug(input.handle)}.${Math.random().toString(36).slice(2, 8)}@${DEMO_DOMAIN}`;
  const handle = input.handle.startsWith("@") ? input.handle : `@${input.handle}`;
  const conversationId = await createConversation(db, { campaignId: input.campaignId, creatorEmail: email, context: demoContext(row.brief.campaign, row.brief.maxFeeGBP ?? 500, { name: input.name, handle }) });
  const { rows } = await db.query<{ creator_id: string }>("UPDATE creators SET demo = true WHERE id = (SELECT creator_id FROM conversations WHERE id = $1) RETURNING id AS creator_id", [conversationId]);
  return { creatorId: rows[0]?.creator_id as string, conversationId };
}

export type DemoCampaignInput = {
  name: string;
  product: string;
  deliverables: string;
  facts: string[];
  budgetGBP: number;
  maxFeeGBP: number;
  postsDueInDays: number;
  tier2FromSales: number;
  tier1Pct: number;
  tier2Pct: number;
  open: boolean;
};

export async function createDemoCampaign(db: Db, input: DemoCampaignInput): Promise<string> {
  const campaign = { name: input.name, product: input.product, deliverables: input.deliverables, facts: input.facts };
  const id = await createCampaign(db, {
    brand: DEMO_BRAND,
    name: input.name,
    budgetGBP: input.budgetGBP,
    postsDueAt: new Date(Date.now() + input.postsDueInDays * 86_400_000).toISOString(),
    brief: { campaign, maxFeeGBP: input.maxFeeGBP },
    open: input.open,
    rules: {
      tiers: [{ tier: 1, commissionPct: input.tier1Pct, fromSales: 0 }, { tier: 2, commissionPct: input.tier2Pct, fromSales: input.tier2FromSales }],
      ambassador: { minDeals: 3, minSales: 150, retainerGBP: 400, postsPerMonth: 2 },
      trending: { minSales: 20, multiple: 3 },
    },
  });
  await db.query("UPDATE campaigns SET demo = true WHERE id = $1", [id]);
  return id;
}

/**
 * The starting point for a visitor: one campaign and creators at different stages, so every part
 * of the cycle has something to show. No model is called and nothing is sent.
 */
export async function seedDemo(db: Db): Promise<void> {
  const campaignId = await createDemoCampaign(db, {
    name: "Spring bouquets",
    product: "A spring bouquet, delivered free",
    deliverables: "2 Instagram reels",
    facts: ["The bouquet is delivered within 3 days of agreeing", "Reels go live within two weeks of delivery", "Payment is made within 30 days of the second reel going live"],
    budgetGBP: 10_000,
    maxFeeGBP: 500,
    postsDueInDays: 18,
    tier2FromSales: 25,
    tier1Pct: 10,
    tier2Pct: 12,
    open: false,
  });
  const offer = async (name: string, handle: string) => {
    const { creatorId, conversationId } = await addDemoCreator(db, { campaignId, name, handle });
    await receiveInbound(db, { conversationId, externalId: `demo-${conversationId}-hello`, body: "Hi! I'd love to work with you. What can you offer for this one?" });
    await db.query("UPDATE inbound_messages SET status = 'done', completed_at = now() WHERE conversation_id = $1", [conversationId]);
    await db.query(
      `INSERT INTO outbound_messages (conversation_id, inbound_id, body, kind, status, sent_at)
       SELECT $1, id, $2, 'reply', 'sent', now() FROM inbound_messages WHERE conversation_id = $1`,
      [conversationId, `Hi ${name},\n\nThanks so much! For two Instagram reels we can offer £350 for the whole deal, plus 10% commission on sales through your own code.\n\nCharlie\n\nCharlie is ${DEMO_BRAND}'s AI partnerships assistant. A person from the team is one message away.`],
    );
    await reserveOffer(db, conversationId, campaignId, 350);
    return { creatorId, conversationId };
  };
  const agreed = async (name: string, handle: string) => {
    const created = await offer(name, handle);
    await recordDealOutcome(db, { conversationId: created.conversationId, campaignId, status: "agreed", feeGBP: 350, commissionPct: 10, posts: 2 });
    const deal = await db.query<{ id: string }>("SELECT id FROM creator_deals WHERE conversation_id = $1", [created.conversationId]);
    return { ...created, dealId: deal.rows[0]?.id as string };
  };
  await offer("Ben", "benbakes");
  await agreed("Chloe", "chloecooks");
  const amara = await agreed("Amara", "amaracreates");
  await recordPerformance(db, amara.dealId, { salesTotal: 6, postUrl: "https://instagram.com/p/demo-amara", source: "seeded" });
}

/** Rate limits for a public link: a sliding window per visitor and route. In memory, so per process. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  allow(key: string, limit: number, windowMs: number): boolean {
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at < windowMs);
    if (recent.length >= limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) this.hits.clear();
    return true;
  }
}
