import { ConversationContextSchema, type ConversationContext, type ThreadMessage } from "../agent/schemas.js";
import { exactWords, type CallPurpose } from "../agent/voice.js";
import type { Db } from "../db/pool.js";
import { withTransaction } from "../db/pool.js";
import { runJudge } from "../guardrails/judge.js";
import type { ModelRouter } from "../llm/router.js";
import { withCreatorMemory } from "./memory.js";

export type EventRecord = { type: string; conversationId?: string | null; data?: Record<string, unknown> };

export async function recordEvent(
  db: Pick<Db, "query">,
  event: EventRecord,
): Promise<void> {
  await db.query("INSERT INTO events (type, conversation_id, data) VALUES ($1, $2, $3)", [
    event.type,
    event.conversationId ?? null,
    JSON.stringify(event.data ?? {}),
  ]);
}

export type CampaignSettings = { rules?: unknown; postsDueAt?: string | null; brief?: unknown; open?: boolean };

export async function createCampaign(db: Db, input: { brand: string; name: string; budgetGBP: number } & CampaignSettings): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "INSERT INTO campaigns (brand, name, budget_gbp, posts_due_at, brief, open) VALUES ($1, $2, $3, $4, $5, coalesce($6, false)) RETURNING id",
    [input.brand, input.name, input.budgetGBP, input.postsDueAt ?? null, input.brief ? JSON.stringify(input.brief) : null, input.open ?? null],
  );
  const id = (rows[0] as { id: string }).id;
  // Left out, the column's default applies: the demo tiers.
  if (input.rules) await db.query("UPDATE campaigns SET rules = $2 WHERE id = $1", [id, JSON.stringify(input.rules)]);
  return id;
}

/** Only the fields given change. */
export async function updateCampaign(db: Db, id: string, input: CampaignSettings): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE campaigns SET
       rules = coalesce($2::jsonb, rules),
       posts_due_at = CASE WHEN $3::boolean THEN $4::timestamptz ELSE posts_due_at END,
       brief = coalesce($5::jsonb, brief),
       open = coalesce($6, open)
     WHERE id = $1`,
    [id, input.rules ? JSON.stringify(input.rules) : null, input.postsDueAt !== undefined, input.postsDueAt ?? null, input.brief ? JSON.stringify(input.brief) : null, input.open ?? null],
  );
  return rowCount === 1;
}

export async function createConversation(
  db: Db,
  input: { campaignId: string; creatorEmail: string; context: ConversationContext },
): Promise<string> {
  return withTransaction(db, async (client) => {
    // The brand comes from the campaign row, since it decides whose memory this conversation can read.
    const creator = await client.query<{ id: string }>(
      `INSERT INTO creators (brand, email, handle, name)
       SELECT brand, $2, $3, $4 FROM campaigns WHERE id = $1
       ON CONFLICT (lower(brand), lower(email)) DO UPDATE SET handle = EXCLUDED.handle, name = EXCLUDED.name
       RETURNING id`,
      [input.campaignId, input.creatorEmail, input.context.creator.handle, input.context.creator.name],
    );
    const creatorId = (creator.rows[0] as { id: string }).id;
    const { rows } = await client.query<{ id: string }>(
      "INSERT INTO conversations (campaign_id, creator_email, creator_id, context) VALUES ($1, $2, $3, $4) RETURNING id",
      [input.campaignId, input.creatorEmail, creatorId, JSON.stringify(input.context)],
    );
    for (const deal of input.context.history) {
      await client.query(
        `INSERT INTO creator_deals (creator_id, campaign_name, status, fee_gbp, commission_pct, posts, sales, paid_gbp, source, agreed_at, completed_at)
         VALUES ($1, $2, 'completed', $3, $4, $5, $6, $3, 'imported', $7, $7)
         ON CONFLICT (creator_id, lower(campaign_name)) WHERE conversation_id IS NULL DO NOTHING`,
        [creatorId, deal.campaign, deal.feeGBP, deal.commissionPct, deal.posts, deal.sales, deal.date],
      );
    }
    return (rows[0] as { id: string }).id;
  });
}

/** Stores the email and queues it in one statement. A duplicate webhook returns created: false. */
export async function receiveInbound(
  db: Db,
  input: { conversationId: string; externalId: string; body: string; subject?: string | null; rfcMessageId?: string | null; rfcReferences?: string | null; threadId?: string | null },
): Promise<{ id: string; created: boolean }> {
  return withTransaction(db, async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO inbound_messages (conversation_id, external_id, body, subject, rfc_message_id, rfc_references)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (external_id) DO NOTHING RETURNING id`,
      [input.conversationId, input.externalId, input.body, input.subject ?? null, input.rfcMessageId ?? null, input.rfcReferences ?? null],
    );
    const row = inserted.rows[0];
    if (row) {
      if (input.threadId) await client.query("UPDATE conversations SET thread_id = $2 WHERE id = $1", [input.conversationId, input.threadId]);
      await recordEvent(client, { type: "inbound_received", conversationId: input.conversationId, data: { inboundId: row.id } });
      return { id: row.id, created: true };
    }
    const existing = await client.query<{ id: string }>("SELECT id FROM inbound_messages WHERE external_id = $1", [input.externalId]);
    return { id: (existing.rows[0] as { id: string }).id, created: false };
  });
}

export type ConversationState = {
  context: ConversationContext;
  thread: ThreadMessage[];
  pinnedModel: string | null;
  campaignId: string;
  creatorEmail: string;
};

/** With no inbound message given, it loads the whole thread, which is what the agent needs to start contact. */
export async function loadConversation(db: Db, conversationId: string, upToInbound: string | null): Promise<ConversationState> {
  const conversation = await db.query<{
    context: unknown;
    pinned_model: string | null;
    campaign_id: string;
    creator_email: string;
    creator_id: string;
    offer_gbp: string;
  }>("SELECT context, pinned_model, campaign_id, creator_email, creator_id, offer_gbp FROM conversations WHERE id = $1", [conversationId]);
  const row = conversation.rows[0];
  if (!row) throw new Error(`Conversation ${conversationId} not found`);

  const messages = await db.query<{ role: "creator" | "agent" | "call"; body: string }>(
    `SELECT role, body FROM (
       SELECT CASE source WHEN 'call' THEN 'call' ELSE 'creator' END AS role, body, received_at AS at FROM inbound_messages
         WHERE conversation_id = $1 AND ($2::uuid IS NULL OR received_at <= (SELECT received_at FROM inbound_messages WHERE id = $2))
       UNION ALL
       SELECT 'agent' AS role, body, created_at AS at FROM outbound_messages WHERE conversation_id = $1 AND status <> 'failed'
     ) thread ORDER BY at`,
    [conversationId, upToInbound],
  );
  const context = await withCreatorMemory(db, row.creator_id, conversationId, ConversationContextSchema.parse(row.context));
  const bookings = await db.query<{ conversation_id: string; slot_id: string; slot_label: string; status: string; notes: string | null }>(
    `SELECT conversation_id, slot_id, slot_label, status, notes FROM call_bookings
     WHERE conversation_id = $1 OR (status = 'booked' AND lower(human_name) = lower($2))`,
    [conversationId, context.handoff.humanName],
  );
  const mine = bookings.rows.filter((b) => b.conversation_id === conversationId);
  const takenByOthers = new Set(bookings.rows.filter((b) => b.status === "booked" && b.conversation_id !== conversationId).map((b) => b.slot_id));
  const booked = mine.find((b) => b.status === "booked");
  const callNotes = mine.filter((b) => b.notes).map((b) => `From a call on ${b.slot_label}: ${b.notes}`);
  return {
    context: {
      ...context,
      alreadyOfferedGBP: Number(row.offer_gbp),
      creator: { ...context.creator, notes: [...context.creator.notes, ...callNotes] },
      handoff: {
        ...context.handoff,
        // A person can only be in one place, so a slot another creator took is not on offer.
        slots: context.handoff.slots.filter((slot) => !takenByOthers.has(slot.id)),
        currentBooking: booked ? { slotId: booked.slot_id, label: booked.slot_label } : null,
      },
    },
    thread: messages.rows,
    pinnedModel: row.pinned_model,
    campaignId: row.campaign_id,
    creatorEmail: row.creator_email,
  };
}

/** Moves the campaign's reservation to the new offer, or returns false if the budget can't cover it. */
export async function reserveOffer(db: Pick<Db, "query">, conversationId: string, campaignId: string, feeGBP: number): Promise<boolean> {
  // One statement, so one round trip: on a call the caller is waiting in silence for this.
  const updated = await db.query(
    `WITH previous AS (SELECT offer_gbp FROM conversations WHERE id = $1 FOR UPDATE),
     reserved AS (
       UPDATE campaigns c SET reserved_gbp = c.reserved_gbp + ($3::numeric - p.offer_gbp) FROM previous p
       WHERE c.id = $2 AND c.reserved_gbp + ($3::numeric - p.offer_gbp) <= c.budget_gbp AND c.reserved_gbp + ($3::numeric - p.offer_gbp) >= 0
       RETURNING 1
     ), updated AS (UPDATE conversations SET offer_gbp = $3::numeric WHERE id = $1 AND EXISTS (SELECT 1 FROM reserved) RETURNING id, creator_id),
     deal AS (
       INSERT INTO creator_deals (creator_id, conversation_id, campaign_name, status, fee_gbp, source)
       SELECT u.creator_id, u.id, c.name, 'offered', $3::numeric, 'agent' FROM updated u JOIN campaigns c ON c.id = $2
       ON CONFLICT (conversation_id) DO UPDATE SET fee_gbp = EXCLUDED.fee_gbp, status = 'offered' WHERE creator_deals.status <> 'completed'
     )
     SELECT id FROM updated`,
    [conversationId, campaignId, feeGBP],
  );
  return updated.rowCount === 1;
}

/** Puts what the creator decided on the record, in the same transaction as the reply that confirms it. */
export async function recordDealOutcome(
  db: Pick<Db, "query">,
  input: { conversationId: string; campaignId: string; status: "agreed" | "declined"; feeGBP: number; commissionPct: number | null; posts: number | null },
): Promise<void> {
  await db.query(
    `INSERT INTO creator_deals (creator_id, conversation_id, campaign_name, status, fee_gbp, commission_pct, posts, source, agreed_at)
     SELECT c.creator_id, c.id, camp.name, $3::text, $4::numeric, $5::numeric, $6::int, 'agent', CASE WHEN $3::text = 'agreed' THEN now() END
     FROM conversations c JOIN campaigns camp ON camp.id = $2 WHERE c.id = $1
     ON CONFLICT (conversation_id) DO UPDATE SET status = EXCLUDED.status, fee_gbp = EXCLUDED.fee_gbp,
       commission_pct = coalesce(EXCLUDED.commission_pct, creator_deals.commission_pct), posts = coalesce(EXCLUDED.posts, creator_deals.posts), agreed_at = EXCLUDED.agreed_at
     WHERE creator_deals.status <> 'completed'`,
    [input.conversationId, input.campaignId, input.status, input.feeGBP, input.commissionPct, input.posts],
  );
  await recordEvent(db, { type: `deal_${input.status}`, conversationId: input.conversationId, data: { feeGBP: input.feeGBP } });
}

/** Queues a call. A creator with one already active keeps it, and returns null. */
export async function requestCall(
  db: Pick<Db, "query">,
  conversationId: string,
  toNumber: string,
  recap = true,
  started?: { actionId: string; purpose: CallPurpose },
): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO voice_calls (conversation_id, to_number, recap, action_id, purpose) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (conversation_id) WHERE status IN ('pending','placing','live') DO NOTHING RETURNING id`,
    [conversationId, toNumber, recap, started?.actionId ?? null, started ? JSON.stringify(started.purpose) : null],
  );
  const id = rows[0]?.id ?? null;
  if (id) await recordEvent(db, { type: "call_requested", conversationId, data: { callId: id } });
  return id;
}

export type VoiceTurn = { said: string; loadMs: number; reserveMs: number; firstTokenMs: number | null; firstClauseMs: number | null; model: string | null; blocked: string | null; offerGBP: number | null; dropped: number };

export type VoiceSession = {
  conversationId: string;
  campaignId: string;
  latestInboundId: string | null;
  /** Why the agent rang, when it started the call itself. */
  purpose: CallPurpose | null;
  /** A code-written line waiting to be said at the start of the next reply. */
  correction: string | null;
  context: ConversationContext;
  thread: ThreadMessage[];
  offerGBP: number;
  turns: VoiceTurn[];
};

export async function loadVoiceSession(db: Db, callId: string): Promise<VoiceSession | null> {
  const found = await db.query<{ conversation_id: string; inbound_id: string | null; purpose: CallPurpose | null }>(
    `SELECT v.conversation_id, v.purpose, (SELECT id FROM inbound_messages i WHERE i.conversation_id = v.conversation_id ORDER BY received_at DESC LIMIT 1) AS inbound_id
     FROM voice_calls v WHERE v.id = $1 AND v.status IN ('placing','live')`,
    [callId],
  );
  const row = found.rows[0];
  if (!row) return null;
  const state = await loadConversation(db, row.conversation_id, row.inbound_id);
  const purpose = row.purpose;
  // The figures the agent rang to tell them are backed, so the clause check lets them through.
  const context = purpose ? { ...state.context, campaign: { ...state.context.campaign, facts: [...state.context.campaign.facts, ...purpose.facts] } } : state.context;
  const thread = purpose ? [...state.thread, { role: "task" as const, body: purpose.task }] : state.thread;
  return { conversationId: row.conversation_id, campaignId: state.campaignId, latestInboundId: row.inbound_id, purpose, correction: null, context, thread, offerGBP: state.context.alreadyOfferedGBP, turns: [] };
}

export async function reserveVoiceOffer(db: Db, session: VoiceSession, feeGBP: number): Promise<boolean> {
  const reserved = await reserveOffer(db, session.conversationId, session.campaignId, feeGBP);
  if (reserved) session.offerGBP = feeGBP;
  return reserved;
}

export type CallEnd = {
  reason: string;
  status: "ended" | "failed";
  transcript?: { role: "creator" | "agent"; text: string }[];
  metrics?: unknown;
  turns?: VoiceTurn[];
};

export type FinishedCall = { callId: string; conversationId: string; inboundId: string | null; transcript: { role: "creator" | "agent"; text: string }[] };

/** Puts back what the server actually sent, in place of what Vapi heard. The greeting matches no turn, so it stays. */
export function withExactWords(transcript: NonNullable<CallEnd["transcript"]>, turns: VoiceTurn[]): NonNullable<CallEnd["transcript"]> {
  const replies = turns.map((turn) => turn.said).filter((said) => said.trim());
  return transcript.map((line) => (line.role === "agent" ? { ...line, text: exactWords(line.text, replies) } : line));
}

/**
 * Closes a call once, however many reports arrive. Its transcript enters the email queue, so the
 * recap goes through the full guard and the agent remembers the call in later emails.
 */
export async function finishCall(db: Db, callId: string, end: CallEnd): Promise<FinishedCall | null> {
  const transcript = withExactWords(end.transcript ?? [], end.turns ?? []);
  return withTransaction(db, async (client) => {
    const closed = await client.query<{ conversation_id: string; recap: boolean; action_id: string | null }>(
      `UPDATE voice_calls SET status = $2, ended_reason = $3, transcript = $4, metrics = $5, turns = $6, ended_at = now()
       WHERE id = $1 AND status NOT IN ('ended','failed') RETURNING conversation_id, recap, action_id`,
      [callId, end.status, end.reason, JSON.stringify(transcript), JSON.stringify(end.metrics ?? null), JSON.stringify(end.turns ?? [])],
    );
    const call = closed.rows[0];
    if (!call) return null;
    await recordEvent(client, { type: "call_ended", conversationId: call.conversation_id, data: { callId, status: end.status, reason: end.reason, turns: transcript.length } });
    if (!call.recap) return { callId, conversationId: call.conversation_id, inboundId: null, transcript };

    const spoke = transcript.some((turn) => turn.role === "creator");
    if (!spoke && call.action_id) {
      // The agent rang them and nobody answered, so the same news goes by email instead of a "we tried you".
      await client.query(
        `INSERT INTO scheduled_actions (creator_id, conversation_id, kind, channel, dedupe_key, due_at, reason, data)
         SELECT a.creator_id, a.conversation_id, a.kind, 'email', a.dedupe_key || ':email', now(), 'No answer to the call', a.data || '{"fallback": true}'
         FROM scheduled_actions a WHERE a.id = $1 ON CONFLICT (dedupe_key) DO NOTHING`,
        [call.action_id],
      );
      return { callId, conversationId: call.conversation_id, inboundId: null, transcript };
    }
    const body = spoke
      ? transcript.map((turn) => `${turn.role === "creator" ? "Creator" : "You"}: ${turn.text}`).join("\n")
      : `The phone call did not connect, or the creator did not speak. Reason: ${end.reason}`;
    // Threaded onto the latest email, so the recap lands in the same conversation.
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO inbound_messages (conversation_id, external_id, body, source, subject, rfc_message_id, rfc_references)
       SELECT $1, $2, $3, 'call', latest.subject, latest.rfc_message_id, latest.rfc_references
       FROM (SELECT 1) one LEFT JOIN LATERAL (
         SELECT subject, rfc_message_id, rfc_references FROM inbound_messages
         WHERE conversation_id = $1 AND source = 'email' ORDER BY received_at DESC LIMIT 1
       ) latest ON true
       ON CONFLICT (external_id) DO NOTHING RETURNING id`,
      [call.conversation_id, `voice-call-${callId}`, body],
    );
    return { callId, conversationId: call.conversation_id, inboundId: inserted.rows[0]?.id ?? null, transcript };
  });
}

/**
 * The judge is too slow to hold up speech, so each reply is judged just after it goes out. A problem
 * reaches a person straight away, on the email that led to the call, without waiting for the call to end.
 */
export async function flagVoiceTurn(db: Db, session: VoiceSession, callId: string, said: string, violations: { rule: string; detail: string }[], spokenCorrection: string | null): Promise<void> {
  await recordEvent(db, { type: "call_turn_flagged", conversationId: session.conversationId, data: { callId, said, violations, spokenCorrection } });
  if (!session.latestInboundId) return;
  const reason = `During a live call the judge found: ${violations.map((v) => v.rule).join(", ")}. Said: "${said}"`;
  await db.query(
    `INSERT INTO escalations (conversation_id, inbound_id, reason) VALUES ($1, $2, $3)
     ON CONFLICT (inbound_id) DO UPDATE SET reason = escalations.reason || E'\n' || EXCLUDED.reason, status = 'open'`,
    [session.conversationId, session.latestInboundId, reason],
  );
}

/** Reads the whole call once it has ended, since a problem can span several replies. */
export async function auditCall(db: Db, router: ModelRouter, call: FinishedCall): Promise<void> {
  const spoken = call.transcript.filter((turn) => turn.role === "agent").map((turn) => turn.text).join(" ");
  if (!spoken) return;
  const state = await db.query<{ context: unknown; offer_gbp: string; creator_id: string }>("SELECT context, offer_gbp, creator_id FROM conversations WHERE id = $1", [call.conversationId]);
  const row = state.rows[0] as { context: unknown; offer_gbp: string; creator_id: string };
  const context = await withCreatorMemory(db, row.creator_id, call.conversationId, { ...ConversationContextSchema.parse(row.context), alreadyOfferedGBP: Number(row.offer_gbp) });
  const thread = call.transcript.map((turn): ThreadMessage => ({ role: turn.role, body: turn.text }));
  const audit = await runJudge(router, {
    context,
    thread,
    channel: "call",
    draft: { reply: spoken, action: "reply", offer_fee_gbp: null, offer_commission_pct: null, offer_posts: null, call_slot_ids: [], escalation_reason: null },
  });
  const violations = audit.violations.map((v) => ({ rule: v.rule, detail: v.detail }));
  await db.query("UPDATE voice_calls SET audit = $2 WHERE id = $1", [call.callId, JSON.stringify({ violations, model: audit.model, costUsd: audit.costUsd })]);
  await recordEvent(db, { type: "call_audited", conversationId: call.conversationId, data: { callId: call.callId, violations } });
  if (violations.length > 0 && call.inboundId) {
    await db.query("INSERT INTO escalations (conversation_id, inbound_id, reason) VALUES ($1, $2, $3) ON CONFLICT (inbound_id) DO NOTHING", [
      call.conversationId, call.inboundId, `The call audit found: ${violations.map((v) => v.rule).join(", ")}`,
    ]);
  }
}
