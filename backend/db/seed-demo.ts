/**
 * Fills a separate schema with creators at every stage of the affiliate cycle, for a demo. It
 * refuses the live schema. The planner then decides what the agent would do next. Nothing here
 * calls a model or sends anything, and sample figures are marked as sample data.
 *
 *   DB_SCHEMA=tano_demo npm run db:seed-demo
 */
import type { ConversationContext } from "../agent/schemas.js";
import { dan } from "../evals/cases/fixtures.js";
import { travel } from "../test/time-travel.js";
import { planLifecycle, recordPerformance, setContact } from "../worker/lifecycle.js";
import { createCampaign, createConversation, receiveInbound, recordDealOutcome, reserveOffer } from "../worker/store.js";
import { migrate } from "./migrate.js";
import { createPool } from "./pool.js";

const url = process.env.DIRECT_URL;
const schema = process.env.DB_SCHEMA ?? "";
if (!url) throw new Error("DIRECT_URL is not set");
if (!/^tano_demo\w*$/.test(schema)) throw new Error("Set DB_SCHEMA to a demo schema such as tano_demo. This never writes to the live schema.");

const db = createPool(url, schema, 2);
try {
  await migrate(db, schema);
  const existing = await db.query("SELECT 1 FROM campaigns LIMIT 1");
  if (existing.rowCount) throw new Error(`${schema} already has data. Drop it first to reseed.`);

  const spring = await createCampaign(db, { brand: "Bloom", name: "Spring bouquets", budgetGBP: 10_000, postsDueAt: new Date(Date.now() + 18 * 86_400_000).toISOString() });
  const base: ConversationContext = {
    ...dan,
    brand: "Bloom",
    agentName: "Charlie",
    campaign: { name: "Spring bouquets", product: "Spring bouquet", deliverables: "2 Instagram reels", facts: ["The bouquet is delivered within 3 days of agreeing", "Reels go live within two weeks"] },
    history: [],
    alreadyOfferedGBP: 0,
    confidential: [],
    policy: { ...dan.policy, maxFeeGBP: 500 },
    handoff: { humanName: "Kieran", slots: [], aiCallEnabled: true },
  };
  const creator = async (name: string, handle: string, history: ConversationContext["history"] = []) => {
    const conversationId = await createConversation(db, { campaignId: spring, creatorEmail: `${handle}@example.com`, context: { ...base, creator: { name, handle: `@${handle}`, notes: [] }, history } });
    await receiveInbound(db, { conversationId, externalId: `${handle}-hello`, body: "Hi! What can you offer for this one?" });
    await db.query("UPDATE inbound_messages SET status = 'done' WHERE conversation_id = $1", [conversationId]);
    await db.query("INSERT INTO outbound_messages (conversation_id, inbound_id, body, kind, status, sent_at) SELECT $1, id, 'We can offer £350 for the two reels, plus 10% commission on sales through your code.', 'reply', 'sent', now() FROM inbound_messages WHERE conversation_id = $1", [conversationId]);
    await reserveOffer(db, conversationId, spring, 350);
    const ids = await db.query<{ creator_id: string }>("SELECT creator_id FROM conversations WHERE id = $1", [conversationId]);
    return { conversationId, creatorId: ids.rows[0]?.creator_id as string };
  };
  const agree = async (conversationId: string) => {
    await recordDealOutcome(db, { conversationId, campaignId: spring, status: "agreed", feeGBP: 350, commissionPct: 10, posts: 2 });
    return (await db.query<{ id: string }>("SELECT id FROM creator_deals WHERE conversation_id = $1", [conversationId])).rows[0]?.id as string;
  };

  // Amara: posted, now trending, and happy to be rung.
  const amara = await creator("Amara", "amaracreates");
  const amaraDeal = await agree(amara.conversationId);
  await setContact(db, amara.creatorId, { phone: "+447700900111", callConsent: true }, "demo");
  // Ben: offered, then silence.
  await creator("Ben", "benbakes");
  // Chloe: agreed, nothing posted yet.
  const chloe = await creator("Chloe", "chloecooks");
  await agree(chloe.conversationId);
  // Dev: three good campaigns behind him, and live again now.
  const dev = await creator("Dev", "devfits", [
    { campaign: "Winter warmers", date: "2026-02-01", feeGBP: 300, commissionPct: 10, posts: 2, sales: 70 },
    { campaign: "Valentine's", date: "2026-02-14", feeGBP: 350, commissionPct: 12, posts: 2, sales: 90 },
  ]);
  const devDeal = await agree(dev.conversationId);
  // Esme: asked to stop.
  const esme = await creator("Esme", "esmestyle");
  await setContact(db, esme.creatorId, { optedOut: true }, "demo");

  // Time passes: Ben's offer goes unanswered for over a week, and posts go up.
  await travel(db, 9 * 24);
  await recordPerformance(db, amaraDeal, { salesTotal: 4, postUrl: "https://instagram.com/p/amara-spring", source: "seeded" });
  await recordPerformance(db, devDeal, { salesTotal: 3, postUrl: "https://instagram.com/p/dev-spring", source: "seeded" });
  await travel(db, 3 * 24);
  await recordPerformance(db, amaraDeal, { salesTotal: 46, source: "seeded" });
  await recordPerformance(db, devDeal, { salesTotal: 9, source: "seeded" });
  await db.query("UPDATE creator_deals SET status = 'completed', completed_at = now(), paid_gbp = fee_gbp WHERE id = $1", [devDeal]);
  // Chloe's deadline is now close.
  await db.query("UPDATE campaigns SET posts_due_at = now() + interval '4 days' WHERE id = $1", [spring]);

  console.log(await planLifecycle(db));
  const { rows } = await db.query<{ kind: string; channel: string; reason: string }>("SELECT kind, channel, reason FROM scheduled_actions ORDER BY due_at");
  console.table(rows);
  console.log((await db.query("SELECT status, proposal FROM approvals")).rows);
} finally {
  await db.end();
}
