import type pg from "pg";
import { buildBrief } from "../agent/brief.js";
import { guardedReply, holdingMessage, slotTakenMessage, withDisclosure, type PipelineResult } from "../agent/pipeline.js";
import type { ConversationContext, ThreadMessage } from "../agent/schemas.js";
import { withTransaction, type Db } from "../db/pool.js";
import { AllModelsUnavailableError, type ModelRouter } from "../llm/router.js";
import { buildInvite } from "./invite.js";
import { PermanentSendError, replySubject, type MailTransport, type SentMail } from "./mail.js";
import { extractPostCount } from "../guardrails/extract.js";
import { asksNoCalls, asksToStop } from "../agent/lifecycle.js";
import { isDemoAddress } from "./demo.js";
import { setContact } from "./lifecycle.js";
import { loadConversation, recordDealOutcome, recordEvent, requestCall, reserveOffer } from "./store.js";

export type WorkerOptions = {
  leaseMs?: number;
  sendLeaseMs?: number;
  sendRetryMs?: number;
  maxFailures?: number;
  holdBackoffMs?: number;
  maxHoldBackoffMs?: number;
  failureBackoffMs?: number;
  /** Test hook that simulates a process dying right after a send, before it is recorded. */
  afterSend?: (outboundId: string) => Promise<void>;
};

type ClaimedInbound = { id: string; conversation_id: string; claim_token: string; holds: number; failures: number; received_at: Date };
type ClaimedOutbound = { id: string; conversation_id: string; inbound_id: string | null; action_id: string | null; own_subject: string | null; body: string; recipient: string; subject: string | null; rfc_message_id: string | null; rfc_references: string | null; recovering: boolean; booking_id: string | null; slot_label: string | null; starts_at: Date | null; human_name: string | null; human_email: string | null };
type PendingNotice = { id: string; conversation_id: string; human_name: string; human_email: string; slot_label: string; starts_at: Date | null; brief: string; creator_email: string };

export class ConversationWorker {
  private readonly leaseMs: number;
  private readonly sendLeaseMs: number;
  private readonly sendRetryMs: number;
  private readonly maxFailures: number;
  private readonly holdBackoffMs: number;
  private readonly maxHoldBackoffMs: number;
  private readonly failureBackoffMs: number;

  constructor(
    private readonly db: Db,
    private readonly router: ModelRouter,
    private readonly mail: MailTransport,
    private readonly options: WorkerOptions = {},
  ) {
    this.leaseMs = options.leaseMs ?? 180_000;
    this.sendLeaseMs = options.sendLeaseMs ?? 30_000;
    this.sendRetryMs = options.sendRetryMs ?? 5_000;
    this.maxFailures = options.maxFailures ?? 3;
    this.holdBackoffMs = options.holdBackoffMs ?? 5_000;
    this.maxHoldBackoffMs = options.maxHoldBackoffMs ?? 60_000;
    this.failureBackoffMs = options.failureBackoffMs ?? 10_000;
  }

  /** Handles at most one inbound message. Returns false if none was ready. */
  async processNextInbound(): Promise<boolean> {
    const claimed = await this.claimInbound();
    if (!claimed) return false;
    const state = await loadConversation(this.db, claimed.conversation_id, claimed.id);
    await this.noteContactWishes(claimed, state.thread.at(-1));
    const started = Date.now();
    try {
      const result = await guardedReply(this.router, {
        context: state.context,
        thread: state.thread,
        pinnedModel: state.pinnedModel,
      });
      await this.commit(claimed, state.campaignId, state.context, state.thread, result, Date.now() - started);
    } catch (err) {
      await this.handleFailure(claimed, state.context, err);
    }
    return true;
  }

  /** Read in code, so "stop emailing me" holds even if the reply forgets to acknowledge it. */
  private async noteContactWishes(claimed: ClaimedInbound, latest: ThreadMessage | undefined): Promise<void> {
    if (latest?.role !== "creator") return;
    const stop = asksToStop(latest.body);
    const noCalls = asksNoCalls(latest.body);
    if (!stop && !noCalls) return;
    const { rows } = await this.db.query<{ creator_id: string }>("SELECT creator_id FROM conversations WHERE id = $1", [claimed.conversation_id]);
    const creatorId = rows[0]?.creator_id;
    if (!creatorId) return;
    await setContact(this.db, creatorId, stop ? { optedOut: true } : { callConsent: false }, stop ? "The creator asked to stop" : "The creator asked not to be rung");
  }

  /** Handles at most one outbound message. Returns false if none was ready. */
  async sendNextOutbound(): Promise<boolean> {
    const claimed = await this.claimOutbound();
    if (!claimed) return false;
    const key = claimed.id;
    try {
      // A lapsed send lease means a process died mid-send, so the email may already have gone.
      // Check first: sending blind is how a creator gets the same email twice.
      // A demo creator's address is on a reserved domain: the message is shown in the app, never mailed.
      if (isDemoAddress(claimed.recipient)) {
        await this.markSent(claimed, { inApp: true }, {});
        return true;
      }
      if (claimed.recovering && (await this.mail.wasDelivered(key))) {
        await this.markSent(claimed, { recovered: true, resent: false }, {});
        return true;
      }
      const sent = await this.mail.send({
        idempotencyKey: key,
        recipient: claimed.recipient,
        body: claimed.body,
        subject: claimed.own_subject ?? replySubject(claimed.subject),
        inReplyTo: claimed.rfc_message_id,
        references: claimed.rfc_references,
        ...this.creatorInvite(claimed),
      });
      await this.options.afterSend?.(claimed.id);
      await this.markSent(claimed, { recovered: claimed.recovering, resent: claimed.recovering && !sent.replayed }, sent);
    } catch (err) {
      if (err instanceof PermanentSendError) {
        await this.markFailed(claimed, err.message);
        return true;
      }
      // The send may have gone through before this failed, so it stays "sending" and comes back
      // through the delivery check above rather than being retried blind.
      await this.db.query(
        "UPDATE outbound_messages SET lease_until = now() + ($2 * interval '1 millisecond') WHERE id = $1",
        [claimed.id, this.sendRetryMs],
      );
      await recordEvent(this.db, { type: "send_failed", conversationId: claimed.conversation_id, data: { outboundId: claimed.id, error: String(err) } });
    }
    return true;
  }

  /** Tells the person taking the call, with the brief and an invite. Returns false if none was ready. */
  async sendNextBookingNotice(): Promise<boolean> {
    const { rows } = await this.db.query<PendingNotice>(
      `WITH next AS (
         SELECT b.id FROM call_bookings b
         WHERE b.notify_status = 'pending' AND b.status = 'booked' AND b.next_notify_at <= now()
         ORDER BY b.created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE call_bookings b SET next_notify_at = now() + ($1 * interval '1 millisecond')
       FROM next, conversations c
       WHERE b.id = next.id AND c.id = b.conversation_id
       RETURNING b.id, b.conversation_id, b.human_name, b.human_email, b.slot_label, b.starts_at, b.brief, c.creator_email`,
      [this.sendLeaseMs],
    );
    const notice = rows[0];
    if (!notice) return false;
    try {
      await this.mail.send({
        idempotencyKey: `booking-${notice.id}`,
        recipient: notice.human_email,
        subject: `Call booked: ${notice.slot_label}`,
        body: `Hi ${notice.human_name},\n\nA creator has booked a call with you for ${notice.slot_label}.\n\n${notice.brief}\n\nThey're at ${notice.creator_email}. Booking ID for your notes: ${notice.id}`,
        ...(notice.starts_at
          ? { attachments: [buildInvite({ uid: `${notice.id}@tano-concept`, startsAt: notice.starts_at, summary: `Creator call: ${notice.creator_email}`, description: notice.brief, organizer: notice.human_email, attendees: [notice.creator_email] })] }
          : {}),
      });
      await this.finishNotice(notice, "sent", "booking_notified", {});
    } catch (err) {
      if (err instanceof PermanentSendError) {
        await this.finishNotice(notice, "failed", "booking_notify_failed", { error: err.message });
        return true;
      }
      await recordEvent(this.db, { type: "booking_notify_retry", conversationId: notice.conversation_id, data: { bookingId: notice.id, error: String(err) } });
    }
    return true;
  }

  private async finishNotice(notice: PendingNotice, status: "sent" | "failed", event: string, data: Record<string, unknown>): Promise<void> {
    await withTransaction(this.db, async (client) => {
      await client.query("UPDATE call_bookings SET notify_status = $2 WHERE id = $1", [notice.id, status]);
      await recordEvent(client, { type: event, conversationId: notice.conversation_id, data: { bookingId: notice.id, ...data } });
    });
  }

  private creatorInvite(claimed: ClaimedOutbound) {
    if (!claimed.booking_id || !claimed.starts_at) return {};
    const organizer = claimed.human_email ?? claimed.recipient;
    return {
      attachments: [
        buildInvite({
          uid: `${claimed.booking_id}@tano-concept`,
          startsAt: claimed.starts_at,
          summary: `Call with ${claimed.human_name}`,
          description: `Your call with ${claimed.human_name}, ${claimed.slot_label}.`,
          organizer,
          attendees: [claimed.recipient],
        }),
      ],
    };
  }

  private async claimInbound(): Promise<ClaimedInbound | null> {
    // Only the oldest unfinished message of a conversation is eligible, so replies stay in order
    // and two workers never handle the same thread at once.
    const { rows } = await this.db.query<ClaimedInbound>(
      `UPDATE inbound_messages SET status = 'processing', claim_token = gen_random_uuid(), lease_until = now() + ($1 * interval '1 millisecond')
       WHERE id = (
         SELECT m.id FROM inbound_messages m
         WHERE ((m.status = 'pending' AND m.next_attempt_at <= now()) OR (m.status = 'processing' AND m.lease_until < now()))
           AND NOT EXISTS (
             SELECT 1 FROM inbound_messages earlier
             WHERE earlier.conversation_id = m.conversation_id
               AND earlier.status IN ('pending','processing')
               AND earlier.received_at < m.received_at
           )
         ORDER BY m.received_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       RETURNING id, conversation_id, claim_token, holds, failures, received_at`,
      [this.leaseMs],
    );
    return rows[0] ?? null;
  }

  private async claimOutbound(): Promise<ClaimedOutbound | null> {
    const { rows } = await this.db.query<ClaimedOutbound>(
      `WITH next AS (
         SELECT o.id, o.status = 'sending' AS recovering FROM outbound_messages o
         WHERE (o.status = 'pending' AND o.next_attempt_at <= now()) OR (o.status = 'sending' AND o.lease_until < now())
         ORDER BY o.created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE outbound_messages o SET status = 'sending', lease_until = now() + ($1 * interval '1 millisecond')
       FROM next
       JOIN outbound_messages m ON m.id = next.id
       JOIN conversations c ON c.id = m.conversation_id
       -- An email the agent started has no message of its own, so it threads onto their latest one.
       LEFT JOIN LATERAL (
         SELECT subject, rfc_message_id, rfc_references FROM inbound_messages
         WHERE (m.inbound_id IS NOT NULL AND id = m.inbound_id) OR (m.inbound_id IS NULL AND conversation_id = m.conversation_id AND source = 'email')
         ORDER BY received_at DESC LIMIT 1
       ) i ON true
       LEFT JOIN call_bookings b ON b.inbound_id = m.inbound_id AND b.status = 'booked'
       WHERE o.id = next.id
       RETURNING o.id, o.conversation_id, o.inbound_id, o.action_id, o.subject AS own_subject, o.body, c.creator_email AS recipient, i.subject, i.rfc_message_id, i.rfc_references, next.recovering,
         b.id AS booking_id, b.slot_label, b.starts_at, b.human_name, b.human_email`,
      [this.sendLeaseMs],
    );
    return rows[0] ?? null;
  }

  private async markSent(claimed: ClaimedOutbound, data: Record<string, unknown>, sent: SentMail): Promise<void> {
    await withTransaction(this.db, async (client) => {
      await client.query(
        "UPDATE outbound_messages SET status = 'sent', sent_at = now(), lease_until = NULL, provider_id = $2, provider_message_id = $3 WHERE id = $1",
        [claimed.id, sent.providerId ?? null, sent.messageId ?? null],
      );
      await recordEvent(client, { type: "message_sent", conversationId: claimed.conversation_id, data: { outboundId: claimed.id, ...data } });
    });
  }

  /** Retrying cannot help, so it stops here and a person gets the case. The creator received nothing. */
  private async markFailed(claimed: ClaimedOutbound, error: string): Promise<void> {
    await withTransaction(this.db, async (client) => {
      await client.query("UPDATE outbound_messages SET status = 'failed', lease_until = NULL, last_error = $2 WHERE id = $1", [claimed.id, error]);
      await client.query(
        "INSERT INTO escalations (conversation_id, inbound_id, action_id, reason) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [claimed.conversation_id, claimed.inbound_id, claimed.action_id, `The reply could not be sent: ${error}`],
      );
      await recordEvent(client, { type: "send_rejected", conversationId: claimed.conversation_id, data: { outboundId: claimed.id, error } });
    });
  }

  /** The reply, budget reservation, thread pin and events all commit together or not at all. */
  private async commit(
    claimed: ClaimedInbound,
    campaignId: string,
    context: ConversationContext,
    thread: ThreadMessage[],
    result: PipelineResult,
    durationMs: number,
  ): Promise<void> {
    await withTransaction(this.db, async (client) => {
      const owned = await client.query(
        "SELECT 1 FROM inbound_messages WHERE id = $1 AND claim_token = $2 AND status = 'processing' FOR UPDATE",
        [claimed.id, claimed.claim_token],
      );
      // Our lease lapsed and another worker took over, so that worker's result stands.
      if (owned.rowCount !== 1) {
        await recordEvent(client, { type: "stale_result_discarded", conversationId: claimed.conversation_id, data: { inboundId: claimed.id } });
        return;
      }

      // If the slot turns out to be gone, the savepoint also undoes the budget for an offer the
      // creator will now never read.
      await client.query("SAVEPOINT before_deal");
      const priced = result.offer.feeGBP === null ? result : await this.reserveBudget(client, claimed, campaignId, context, result);
      const final = priced.outcome === "send" && priced.bookSlotId ? await this.bookCall(client, claimed, context, thread, priced) : priced;

      if (final.outcome === "send" && final.offer.commissionPct !== null) {
        await client.query("UPDATE creator_deals SET commission_pct = $2 WHERE conversation_id = $1", [claimed.conversation_id, final.offer.commissionPct]);
      }
      if (final.outcome === "send" && final.dealOutcome) {
        await recordDealOutcome(client, {
          conversationId: claimed.conversation_id,
          campaignId,
          status: final.dealOutcome.status,
          feeGBP: final.dealOutcome.feeGBP,
          commissionPct: final.offer.commissionPct,
          posts: final.offer.posts ?? extractPostCount(context.campaign.deliverables),
        });
      }
      if (final.outcome === "send" && final.aiCallNumber) {
        // They gave a number and asked to be rung, which is consent for later check-in calls too.
        await client.query(
          "UPDATE creators SET phone = $2, call_consent_at = coalesce(call_consent_at, now()) WHERE id = (SELECT creator_id FROM conversations WHERE id = $1)",
          [claimed.conversation_id, final.aiCallNumber],
        );
        await requestCall(client, claimed.conversation_id, final.aiCallNumber);
      }

      await client.query(
        `INSERT INTO outbound_messages (conversation_id, inbound_id, body, kind, model) VALUES ($1, $2, $3, $4, $5)`,
        [claimed.conversation_id, claimed.id, final.reply, final.outcome === "escalate" ? "holding" : "reply", final.model],
      );
      if (final.outcome === "escalate") {
        await client.query(
          "INSERT INTO escalations (conversation_id, inbound_id, reason) VALUES ($1, $2, $3) ON CONFLICT (inbound_id) DO NOTHING",
          [claimed.conversation_id, claimed.id, final.escalationReason ?? "Unspecified"],
        );
      }
      await client.query("UPDATE conversations SET pinned_model = $2 WHERE id = $1", [claimed.conversation_id, final.model]);
      await client.query(
        "UPDATE inbound_messages SET status = 'done', completed_at = now(), lease_until = NULL, last_error = NULL WHERE id = $1",
        [claimed.id],
      );

      for (const attempt of final.attempts) {
        for (const violation of attempt.violations) {
          await recordEvent(client, {
            type: "guardrail_blocked",
            conversationId: claimed.conversation_id,
            data: { model: attempt.model, rule: violation.rule, source: violation.source, detail: violation.detail, draft: attempt.draft.reply },
          });
        }
      }
      if (final.failedOverFrom.length > 0) {
        await recordEvent(client, { type: "conversation_failed_over", conversationId: claimed.conversation_id, data: { from: final.failedOverFrom, to: final.model } });
      }
      if (final.outcome === "escalate") {
        await recordEvent(client, { type: "escalated", conversationId: claimed.conversation_id, data: { reason: final.escalationReason } });
      }
      await recordEvent(client, {
        type: "reply_ready",
        conversationId: claimed.conversation_id,
        data: {
          inboundId: claimed.id,
          model: final.model,
          outcome: final.outcome,
          action: final.action,
          feeGBP: final.offer.feeGBP,
          costUsd: final.costUsd,
          durationMs,
          draftLatencyMs: final.draftLatencyMs,
          guardLatencyMs: final.guardLatencyMs,
          rewrites: Math.max(0, final.attempts.length - 1),
          waitedMs: Date.now() - claimed.received_at.getTime(),
        },
      });
    });
  }

  /**
   * The booking commits with the reply that confirms it, so neither can exist without the other.
   * The unique indexes settle a race for one slot, and the loser gets a code-written reply.
   */
  private async bookCall(
    client: pg.PoolClient,
    claimed: ClaimedInbound,
    context: ConversationContext,
    thread: ThreadMessage[],
    result: PipelineResult,
  ): Promise<PipelineResult> {
    const { handoff } = context;
    const slot = handoff.slots.find((candidate) => candidate.id === result.bookSlotId);
    if (!slot) throw new Error(`Slot ${result.bookSlotId} passed the guard but is not available`);
    if (handoff.currentBooking?.slotId === slot.id) return result;

    await client.query(
      "UPDATE call_bookings SET status = 'cancelled', cancelled_at = now() WHERE conversation_id = $1 AND status = 'booked'",
      [claimed.conversation_id],
    );
    const offered = await client.query<{ offer_gbp: string }>("SELECT offer_gbp FROM conversations WHERE id = $1", [claimed.conversation_id]);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO call_bookings (conversation_id, inbound_id, human_name, human_email, slot_id, slot_label, starts_at, brief, notify_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (lower(human_name), slot_id) WHERE status = 'booked' DO NOTHING
       RETURNING id`,
      [
        claimed.conversation_id, claimed.id, handoff.humanName, handoff.humanEmail ?? null, slot.id, slot.label, slot.startsAt ?? null,
        buildBrief(context, thread, Number((offered.rows[0] as { offer_gbp: string }).offer_gbp)),
        handoff.humanEmail ? "pending" : "none",
      ],
    );
    const booking = inserted.rows[0];
    if (booking) {
      await recordEvent(client, { type: "call_booked", conversationId: claimed.conversation_id, data: { bookingId: booking.id, slotId: slot.id, slot: slot.label, human: handoff.humanName } });
      return result;
    }

    await client.query("ROLLBACK TO SAVEPOINT before_deal");
    await recordEvent(client, { type: "slot_taken", conversationId: claimed.conversation_id, data: { slotId: slot.id } });
    const remaining = handoff.slots.filter((candidate) => candidate.id !== slot.id).map((candidate) => candidate.label);
    const unpriced = { ...result, offer: { feeGBP: null, commissionPct: null, posts: null }, bookSlotId: null, aiCallNumber: null, dealOutcome: null };
    if (remaining.length === 0) {
      return { ...unpriced, outcome: "escalate", action: "escalate", reply: holdingMessage(context), escalationReason: `${handoff.humanName} has no free slots left.` };
    }
    return { ...unpriced, action: "offer_human_call", reply: withDisclosure(slotTakenMessage(context, slot.label, remaining), context) };
  }

  /**
   * Per-creator limits alone cannot stop overspending, because thousands of individually valid
   * offers can still exceed a campaign's budget. This reserves the money atomically, and an offer
   * that does not fit goes to a person instead of the creator.
   */
  private async reserveBudget(
    client: pg.PoolClient,
    claimed: ClaimedInbound,
    campaignId: string,
    context: ConversationContext,
    result: PipelineResult,
  ): Promise<PipelineResult> {
    const fee = result.offer.feeGBP as number;
    if (await reserveOffer(client, claimed.conversation_id, campaignId, fee)) return result;
    await recordEvent(client, { type: "campaign_budget_exhausted", conversationId: claimed.conversation_id, data: { campaignId, feeGBP: fee } });
    return {
      ...result,
      outcome: "escalate",
      reply: holdingMessage(context),
      action: "escalate",
      offer: { feeGBP: null, commissionPct: null, posts: null },
      callSlotIds: [],
      bookSlotId: null,
      aiCallNumber: null,
      dealOutcome: null,
      escalationReason: `The campaign budget cannot cover a £${fee} offer.`,
    };
  }

  private async handleFailure(claimed: ClaimedInbound, context: ConversationContext, err: unknown): Promise<void> {
    if (err instanceof AllModelsUnavailableError) {
      // An outage says nothing about this message, so it does not use up its failure budget.
      // It waits in the queue, and nothing unaudited ever goes out.
      const delay = Math.min(this.holdBackoffMs * 2 ** claimed.holds, this.maxHoldBackoffMs);
      await withTransaction(this.db, async (client) => {
        await client.query(
          `UPDATE inbound_messages SET status = 'pending', holds = holds + 1, lease_until = NULL, last_error = $3,
             next_attempt_at = now() + ($2 * interval '1 millisecond') WHERE id = $1 AND claim_token = $4`,
          [claimed.id, delay, err.message, claimed.claim_token],
        );
        await recordEvent(client, { type: "message_held", conversationId: claimed.conversation_id, data: { inboundId: claimed.id, scope: err.scope, retryInMs: delay, failures: err.failures, error: err.message } });
      });
      return;
    }

    const failures = claimed.failures + 1;
    const message = err instanceof Error ? err.message : String(err);
    if (failures < this.maxFailures) {
      await withTransaction(this.db, async (client) => {
        await client.query(
          `UPDATE inbound_messages SET status = 'pending', failures = $2, lease_until = NULL, last_error = $3,
             next_attempt_at = now() + ($4 * interval '1 millisecond') WHERE id = $1 AND claim_token = $5`,
          [claimed.id, failures, message, this.failureBackoffMs * failures, claimed.claim_token],
        );
        await recordEvent(client, { type: "processing_failed", conversationId: claimed.conversation_id, data: { inboundId: claimed.id, failures, error: message } });
      });
      return;
    }

    // Out of retries. The creator still gets an honest holding reply, and a person gets the problem.
    const reason = `Processing failed ${failures} times: ${message}`;
    await withTransaction(this.db, async (client) => {
      const updated = await client.query(
        `UPDATE inbound_messages SET status = 'failed', failures = $2, lease_until = NULL, last_error = $3, completed_at = now()
         WHERE id = $1 AND claim_token = $4`,
        [claimed.id, failures, message, claimed.claim_token],
      );
      if (updated.rowCount !== 1) return;
      await client.query("INSERT INTO outbound_messages (conversation_id, inbound_id, body, kind) VALUES ($1, $2, $3, 'holding')", [claimed.conversation_id, claimed.id, holdingMessage(context)]);
      await client.query("INSERT INTO escalations (conversation_id, inbound_id, reason) VALUES ($1, $2, $3)", [claimed.conversation_id, claimed.id, reason]);
      await recordEvent(client, { type: "escalated", conversationId: claimed.conversation_id, data: { reason } });
    });
  }
}

export function runWorkerLoop(
  worker: ConversationWorker,
  options: { inboundConcurrency: number; sendConcurrency: number; idleMs: number; onError: (err: unknown) => void },
): () => Promise<void> {
  let running = true;
  const loop = async (step: () => Promise<boolean>) => {
    while (running) {
      try {
        if (!(await step())) await new Promise((resolve) => setTimeout(resolve, options.idleMs));
      } catch (err) {
        options.onError(err);
        await new Promise((resolve) => setTimeout(resolve, options.idleMs));
      }
    }
  };
  const loops = [
    ...Array.from({ length: options.inboundConcurrency }, () => loop(() => worker.processNextInbound())),
    ...Array.from({ length: options.sendConcurrency }, () => loop(async () => (await worker.sendNextOutbound()) || worker.sendNextBookingNotice())),
  ];
  return async () => {
    running = false;
    await Promise.all(loops);
  };
}
