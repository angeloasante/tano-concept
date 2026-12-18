import { SUMMARY_JSON_SCHEMA, SummaryOutput, cleanSummary, creatorHealth, summaryMessages, type CreatorFacts, type CreatorSummary } from "../agent/memory.js";
import type { ConversationContext } from "../agent/schemas.js";
import type { Db } from "../db/pool.js";
import type { ModelRouter } from "../llm/router.js";
import { recordEvent } from "./store.js";

const MAX_MESSAGES = 40;
const MAX_MESSAGE_CHARS = 2000;
const QUIET_MS = 10 * 60_000;
const RETRY_FAILED_MS = 60 * 60_000;

type FactsRow = {
  deals_agreed: number; deals_completed: number; deals_declined: number; posts: number; sales: number; paid_gbp: string; calls: number;
  messages_from_creator: number; open_problems: number; average_reply_hours: number | null; last_contact: Date | null;
};

/** Worked out from the records each time, so it can't drift away from them. */
export async function creatorFacts(db: Pick<Db, "query">, creatorId: string): Promise<CreatorFacts> {
  const { rows } = await db.query<FactsRow>(
    `WITH mine AS (SELECT id FROM conversations WHERE creator_id = $1)
     SELECT
       (SELECT count(*)::int FROM creator_deals WHERE creator_id = $1 AND status = 'agreed') AS deals_agreed,
       (SELECT count(*)::int FROM creator_deals WHERE creator_id = $1 AND status = 'completed') AS deals_completed,
       (SELECT count(*)::int FROM creator_deals WHERE creator_id = $1 AND status = 'declined') AS deals_declined,
       (SELECT coalesce(sum(posts), 0)::int FROM creator_deals WHERE creator_id = $1 AND status = 'completed') AS posts,
       -- Sales keep coming in while a post is live, so those count too, not only finished deals.
       (SELECT coalesce(sum(sales), 0)::int FROM creator_deals WHERE creator_id = $1 AND status IN ('agreed','completed')) AS sales,
       (SELECT coalesce(sum(paid_gbp), 0) FROM creator_deals WHERE creator_id = $1 AND status = 'completed') AS paid_gbp,
       (SELECT count(*)::int FROM voice_calls WHERE conversation_id IN (SELECT id FROM mine) AND transcript @> '[{"role":"creator"}]') AS calls,
       (SELECT count(*)::int FROM inbound_messages WHERE conversation_id IN (SELECT id FROM mine) AND source = 'email') AS messages_from_creator,
       (SELECT count(*)::int FROM escalations WHERE conversation_id IN (SELECT id FROM mine) AND status = 'open') AS open_problems,
       (SELECT (avg(extract(epoch FROM i.received_at - sent.at)) / 3600)::float FROM inbound_messages i
          CROSS JOIN LATERAL (SELECT max(o.sent_at) AS at FROM outbound_messages o WHERE o.conversation_id = i.conversation_id AND o.sent_at < i.received_at) sent
          WHERE i.conversation_id IN (SELECT id FROM mine) AND i.source = 'email' AND sent.at IS NOT NULL) AS average_reply_hours,
       (SELECT max(at) FROM (
          SELECT received_at AS at FROM inbound_messages WHERE conversation_id IN (SELECT id FROM mine)
          UNION ALL SELECT sent_at FROM outbound_messages WHERE conversation_id IN (SELECT id FROM mine)
        ) contact) AS last_contact`,
    [creatorId],
  );
  const row = rows[0] as FactsRow;
  return {
    dealsAgreed: row.deals_agreed,
    dealsCompleted: row.deals_completed,
    dealsDeclined: row.deals_declined,
    posts: row.posts,
    sales: row.sales,
    paidGBP: Number(row.paid_gbp),
    calls: row.calls,
    messagesFromCreator: row.messages_from_creator,
    openProblems: row.open_problems,
    averageReplyHours: row.average_reply_hours,
    lastContact: row.last_contact,
  };
}

/**
 * Fills a conversation's context from the creator's record, so the prompt, the code rules and the
 * judge all read the same memory. A deal in this conversation is the live negotiation, not history.
 */
export async function withCreatorMemory(db: Pick<Db, "query">, creatorId: string, conversationId: string, context: ConversationContext): Promise<ConversationContext> {
  const [deals, creator, notes, facts] = await Promise.all([
    db.query<{ campaign_name: string; status: "agreed" | "completed"; fee_gbp: string; commission_pct: string | null; posts: number | null; sales: number | null; at: Date }>(
      `SELECT campaign_name, status, fee_gbp, commission_pct, posts, sales, coalesce(completed_at, agreed_at, created_at) AS at FROM creator_deals
       WHERE creator_id = $1 AND status IN ('agreed','completed') AND conversation_id IS DISTINCT FROM $2 ORDER BY at`,
      [creatorId, conversationId],
    ),
    db.query<{ summary: CreatorSummary | null }>("SELECT summary FROM creators WHERE id = $1", [creatorId]),
    db.query<{ slot_label: string; notes: string }>(
      `SELECT b.slot_label, b.notes FROM call_bookings b JOIN conversations c ON c.id = b.conversation_id
       WHERE c.creator_id = $1 AND b.conversation_id <> $2 AND b.notes IS NOT NULL ORDER BY b.notes_at`,
      [creatorId, conversationId],
    ),
    creatorFacts(db, creatorId),
  ]);
  const summary = creator.rows[0]?.summary ?? null;
  return {
    ...context,
    history: deals.rows.map((deal) => ({
      campaign: deal.campaign_name,
      date: deal.at.toISOString().slice(0, 10),
      status: deal.status,
      feeGBP: Number(deal.fee_gbp),
      commissionPct: deal.commission_pct === null ? null : Number(deal.commission_pct),
      posts: deal.posts ?? 0,
      sales: deal.sales,
    })),
    creator: {
      ...context.creator,
      notes: [...context.creator.notes, ...notes.rows.map((b) => `From a call on ${b.slot_label}: ${b.notes}`)],
      ...(summary ? { summary: { notes: summary.notes, unverifiedClaims: summary.creator_claims, openQuestions: summary.open_questions } } : {}),
    },
    record: {
      dealsCompleted: facts.dealsCompleted,
      dealsInProgress: facts.dealsAgreed,
      totalPosts: facts.posts,
      totalSales: facts.sales,
      callsSoFar: facts.calls,
      openProblems: facts.openProblems,
      lastContact: facts.lastContact?.toISOString().slice(0, 10) ?? null,
    },
  };
}

export async function creatorCard(db: Pick<Db, "query">, creatorId: string) {
  const creator = await db.query<{ id: string; brand: string; email: string; handle: string; name: string; summary: CreatorSummary | null; summary_at: Date | null }>(
    "SELECT id, brand, email, handle, name, summary, summary_at FROM creators WHERE id = $1",
    [creatorId],
  );
  const row = creator.rows[0];
  if (!row) return null;
  const [facts, deals, messages] = await Promise.all([
    creatorFacts(db, creatorId),
    db.query(
      `SELECT id, campaign_name, status, fee_gbp, commission_pct, posts, sales, paid_gbp, source, agreed_at, completed_at, created_at
       FROM creator_deals WHERE creator_id = $1 ORDER BY coalesce(completed_at, agreed_at, created_at) DESC`,
      [creatorId],
    ),
    db.query(
      `SELECT * FROM (
         SELECT i.id, 'creator' AS direction, i.source, i.body, i.received_at AS at, camp.name AS campaign FROM inbound_messages i
           JOIN conversations c ON c.id = i.conversation_id JOIN campaigns camp ON camp.id = c.campaign_id WHERE c.creator_id = $1
         UNION ALL
         SELECT o.id, 'agent', o.kind, o.body, coalesce(o.sent_at, o.created_at), camp.name FROM outbound_messages o
           JOIN conversations c ON c.id = o.conversation_id JOIN campaigns camp ON camp.id = c.campaign_id WHERE c.creator_id = $1
       ) timeline ORDER BY at DESC LIMIT 200`,
      [creatorId],
    ),
  ]);
  return { ...row, facts, health: creatorHealth(facts), deals: deals.rows, messages: messages.rows };
}

/**
 * Rewrites one summary once a creator has gone quiet, never while replying, so a failure here can't
 * hold up a message. The agent still has the facts if the summary is old or missing.
 */
export async function refreshNextSummary(db: Db, router: ModelRouter, options: { quietMs?: number } = {}): Promise<boolean> {
  const quietMs = options.quietMs ?? QUIET_MS;
  const due = await db.query<{ id: string }>(
    `WITH activity AS (
       SELECT c.creator_id, max(i.received_at) AS at FROM inbound_messages i JOIN conversations c ON c.id = i.conversation_id GROUP BY 1
     )
     UPDATE creators SET summary_attempt_at = now()
     WHERE id = (
       SELECT cr.id FROM creators cr JOIN activity a ON a.creator_id = cr.id
       WHERE a.at < now() - ($1 * interval '1 millisecond')
         AND (cr.summary_at IS NULL OR a.at > cr.summary_at)
         AND (cr.summary_attempt_at IS NULL OR a.at > cr.summary_attempt_at OR cr.summary_attempt_at < now() - ($2 * interval '1 millisecond'))
       ORDER BY a.at LIMIT 1 FOR UPDATE OF cr SKIP LOCKED
     ) RETURNING id`,
    [quietMs, RETRY_FAILED_MS],
  );
  const creatorId = due.rows[0]?.id;
  if (!creatorId) return false;

  const { rows } = await db.query<{ role: string; body: string }>(
    `SELECT role, body FROM (
       SELECT CASE i.source WHEN 'call' THEN 'phone call' ELSE 'creator' END AS role, i.body, i.received_at AS at FROM inbound_messages i JOIN conversations c ON c.id = i.conversation_id WHERE c.creator_id = $1
       UNION ALL
       SELECT 'brand', o.body, o.created_at FROM outbound_messages o JOIN conversations c ON c.id = o.conversation_id WHERE c.creator_id = $1
     ) timeline ORDER BY at DESC LIMIT $2`,
    [creatorId, MAX_MESSAGES],
  );
  const oldestFirst = rows.reverse().map((m) => ({ role: m.role, body: m.body.slice(0, MAX_MESSAGE_CHARS) }));
  const routed = await router.complete({
    // The judge's models are cheap and quick, and this is not worth a drafting model.
    task: "judge",
    buildMessages: () => summaryMessages(oldestFirst),
    schema: SUMMARY_JSON_SCHEMA,
    parse: SummaryOutput,
    maxTokens: 6000,
  });
  await db.query("UPDATE creators SET summary = $2, summary_at = now() WHERE id = $1", [creatorId, JSON.stringify(cleanSummary(routed.value))]);
  await recordEvent(db, { type: "creator_summary_updated", data: { creatorId, model: routed.model, costUsd: routed.completion.costUsd } });
  return true;
}

export function runSummaries(db: Db, router: ModelRouter, options: { intervalMs: number; onError: (err: unknown) => void }): () => Promise<void> {
  let running = true;
  let wake = () => {};
  const loop = (async () => {
    while (running) {
      try {
        await refreshNextSummary(db, router);
      } catch (err) {
        options.onError(err);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, options.intervalMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  })();
  return async () => {
    running = false;
    wake();
    await loop;
  };
}
