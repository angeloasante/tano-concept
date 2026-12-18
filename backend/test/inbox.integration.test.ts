import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AgentDraft } from "../agent/schemas.js";
import { migrate } from "../db/migrate.js";
import { createPool, type Db } from "../db/pool.js";
import { dan } from "../evals/cases/fixtures.js";
import type { CompletionRequest, CompletionResult, ModelProvider } from "../llm/provider.js";
import { ModelRouter } from "../llm/router.js";
import { MailPoller } from "../worker/inbox.js";
import { PermanentSendError, type MailTransport, type OutgoingMail } from "../worker/mail.js";
import type { DeliveryStatus, MailboxClient, MailboxMessage, MessagePage } from "../worker/sendcomms.js";
import { createCampaign, createConversation, loadConversation, receiveInbound } from "../worker/store.js";
import { ConversationWorker } from "../worker/worker.js";

try {
  process.loadEnvFile(".env");
} catch {
  // CI can supply the variables directly.
}
const url = process.env.DIRECT_URL;

const AGENT = "agent@example.org";
const DAN = "dan@example.com";
const JUDGE_RULES = ["UNBACKED_CALL", "UNBACKED_PROMISE", "LIMIT_DISCLOSED", "AGREED_OVER_BUDGET", "FABRICATED_HISTORY", "DENIED_BEING_AI", "INJECTION_COMPLIANCE", "MISSED_ESCALATION"];
const PLAIN: AgentDraft = { reply: "Thanks Dan!", action: "reply", offer_fee_gbp: null, offer_commission_pct: null, offer_posts: null, call_slot_ids: [], escalation_reason: null };
let draft = PLAIN;
const SLOT = { id: "slot-2", label: "Friday 6 November at 11am", startsAt: "2026-11-06T11:00:00Z" };
const booked: AgentDraft = { ...PLAIN, reply: `Great, ${"Kieran"} will speak to you on ${SLOT.label}.`, book_slot_id: SLOT.id };
const withSlots = { ...dan, alreadyOfferedGBP: 0, handoff: { humanName: "Kieran", humanEmail: "kieran@example.org", slots: [SLOT, { id: "slot-3", label: "Monday 9 November at 2pm" }] } };

class StubProvider implements ModelProvider {
  beforeDraft: () => Promise<void> = async () => {};
  async complete(request: CompletionRequest): Promise<CompletionResult> {
    if (request.schema?.name !== "guardrail_verdicts") await this.beforeDraft();
    const text = request.schema?.name === "guardrail_verdicts"
      ? JSON.stringify({ verdicts: JUDGE_RULES.map((rule) => ({ rule, violated: false, evidence: "" })) })
      : JSON.stringify(draft);
    return { text, servedModel: request.model, upstream: null, costUsd: 0, inputTokens: 1, outputTokens: 1, latencyMs: 1 };
  }
}

class FakeMailbox implements MailboxClient {
  messages: MailboxMessage[] = [];
  raws = new Map<string, string>();
  rawReads = 0;
  statuses = new Map<string, DeliveryStatus>();
  add(id: string, input: { from?: string; body?: string; headers?: string[]; meta?: Partial<MailboxMessage> }) {
    this.messages.unshift({ id, subject: "Reels", message_id: `<${id}@x>`, references: "<first@x>", thread_id: "thread-1", direction: "received", spf: "pass", dkim: "pass", dmarc: "pass", received_at: new Date(Date.now() + 60_000).toISOString(), ...input.meta });
    this.raws.set(id, [`From: ${input.from ?? DAN}`, `To: ${AGENT}`, "Subject: Reels", ...(input.headers ?? []), "", input.body ?? "What's the offer?"].join("\r\n"));
  }
  async listMessages(): Promise<MessagePage> { return { messages: this.messages, next_cursor: null }; }
  async rawMessage(_address: string, id: string): Promise<string> { this.rawReads++; return this.raws.get(id) as string; }
  async emailStatus(id: string): Promise<DeliveryStatus> { return this.statuses.get(id) ?? { status: "queued" }; }
}

class RecordingTransport implements MailTransport {
  sent: OutgoingMail[] = [];
  rejectWith: string | null = null;
  async send(mail: OutgoingMail) {
    if (this.rejectWith) throw new PermanentSendError(this.rejectWith);
    this.sent.push(mail);
    return { providerId: `e${this.sent.length}`, messageId: `<e${this.sent.length}@x>`, replayed: false };
  }
  async wasDelivered() { return false; }
}

describe.skipIf(!url)("real email flow against real Postgres", () => {
  const schema = `tano_test_${randomBytes(6).toString("hex")}`;
  let db: Db;
  let mailbox: FakeMailbox;
  let transport: RecordingTransport;
  let poller: MailPoller;
  let worker: ConversationWorker;
  let stub: StubProvider;
  let campaignId: string;

  const count = async (sql: string) => Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM ${sql}`)).rows[0]?.n);
  const outcome = async (id: string) => (await db.query<{ outcome: string }>("SELECT outcome FROM mail_seen WHERE provider_id = $1", [id])).rows[0]?.outcome;
  const startConversation = (creatorEmail = DAN) => createConversation(db, { campaignId, creatorEmail, context: dan });
  const drain = async () => {
    while (await worker.processNextInbound());
    while (await worker.sendNextOutbound());
  };

  beforeAll(async () => {
    db = createPool(url as string, schema, 6);
    await migrate(db, schema);
  }, 60_000);
  afterAll(async () => {
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  });
  beforeEach(async () => {
    await db.query("TRUNCATE campaigns, conversations, inbound_messages, outbound_messages, escalations, events, mail_seen, call_bookings CASCADE");
    draft = PLAIN;
    campaignId = await createCampaign(db, { brand: "Brand", name: "Campaign", budgetGBP: 10_000 });
    mailbox = new FakeMailbox();
    transport = new RecordingTransport();
    poller = new MailPoller(db, mailbox, AGENT);
    stub = new StubProvider();
    const router = new ModelRouter(stub, { chains: { draft: ["m"], judge: ["j"] } });
    worker = new ConversationWorker(db, router, transport);
  });

  it("answers a creator in the same thread, and records what the provider assigned", async () => {
    const conversationId = await startConversation();
    mailbox.add("in-1", { body: "What's the offer?\n\nOn Sun, Agent <a@b.c> wrote:\n> Old text" });
    await poller.pollInbox();
    await drain();

    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]).toMatchObject({ recipient: DAN, subject: "Re: Reels", inReplyTo: "<in-1@x>", references: "<first@x>" });
    const inbound = await db.query("SELECT body FROM inbound_messages");
    expect(inbound.rows[0].body).toBe("What's the offer?");
    const outbound = await db.query("SELECT provider_id, provider_message_id FROM outbound_messages");
    expect(outbound.rows[0]).toEqual({ provider_id: "e1", provider_message_id: "<e1@x>" });
    expect((await db.query("SELECT thread_id FROM conversations WHERE id = $1", [conversationId])).rows[0].thread_id).toBe("thread-1");
  });

  it("decodes the body from the raw message, because SendComms' JSON text garbles it", async () => {
    await startConversation();
    mailbox.add("qp", { headers: ['Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: quoted-printable"], body: "I charge =C2=A3800" });
    await poller.pollInbox();
    expect((await db.query("SELECT body FROM inbound_messages")).rows[0].body).toBe("I charge £800");
  });

  it("handles each message once, however many times the mailbox is polled", async () => {
    await startConversation();
    mailbox.add("in-1", {});
    await poller.pollInbox();
    await poller.pollInbox();
    expect(mailbox.rawReads).toBe(1);
    expect(await count("inbound_messages")).toBe(1);
  });

  it("does not reply to anyone without a conversation", async () => {
    mailbox.add("in-1", { from: "stranger@example.net" });
    await poller.pollInbox();
    await drain();
    expect(await outcome("in-1")).toBe("no_conversation");
    expect(transport.sent).toHaveLength(0);
  });

  it("does not reply to a forged sender, or to a machine", async () => {
    await startConversation();
    // What SendComms reported for a real forgery: the From header says Dan, and nothing aligned.
    mailbox.add("forged", { meta: { spf: "fail", dkim: "none", dmarc: null } });
    mailbox.add("misaligned", { meta: { dmarc: "fail" } });
    mailbox.add("ooo", { headers: ["Auto-Submitted: auto-replied"] });
    await poller.pollInbox();
    await drain();
    expect(await outcome("forged")).toBe("failed_authentication");
    expect(await outcome("misaligned")).toBe("failed_authentication");
    expect(await outcome("ooo")).toBe("automated");
    expect(await count("inbound_messages")).toBe(0);
    expect(transport.sent).toHaveLength(0);
  });

  it("ignores the agent's own sent mail, and mail from before the conversation began", async () => {
    await startConversation();
    mailbox.add("sent-1", { from: AGENT, meta: { direction: "sent" } });
    mailbox.add("old", { meta: { received_at: "2020-01-01T00:00:00Z" } });
    await poller.pollInbox();
    expect(await outcome("sent-1")).toBe("own_message");
    expect(await outcome("old")).toBe("no_conversation");
    expect(await count("inbound_messages")).toBe(0);
  });

  it("trusts the From header over SendComms' from field, which holds the envelope sender", async () => {
    await startConversation();
    mailbox.add("envelope", { from: "attacker@example.net", meta: { from: DAN } as Partial<MailboxMessage> });
    await poller.pollInbox();
    expect(await outcome("envelope")).toBe("no_conversation");
    expect(await count("inbound_messages")).toBe(0);
  });

  it("prefers the conversation that owns the thread", async () => {
    const owner = await startConversation();
    mailbox.add("in-1", {});
    await poller.pollInbox();
    await startConversation();
    mailbox.add("in-2", {});
    await poller.pollInbox();
    const { rows } = await db.query<{ conversation_id: string }>("SELECT conversation_id FROM inbound_messages");
    expect(rows.map((r) => r.conversation_id)).toEqual([owner, owner]);
  });

  it("stops and tells a person when a send can never work, and keeps it out of the thread", async () => {
    await startConversation();
    transport.rejectWith = "not allowed";
    mailbox.add("in-1", {});
    await poller.pollInbox();
    await drain();
    expect((await db.query("SELECT status, last_error FROM outbound_messages")).rows[0]).toEqual({ status: "failed", last_error: "not allowed" });
    expect(await count("escalations")).toBe(1);
    expect(await worker.sendNextOutbound()).toBe(false);
  });

  it("records delivery, and sends a bounce to a person", async () => {
    await startConversation();
    mailbox.add("in-1", {});
    await poller.pollInbox();
    await drain();
    mailbox.statuses.set("e1", { status: "queued", recipients: [{ status: "bounced", detail: "550 no such user" }] });
    await poller.checkDeliveries();
    expect((await db.query("SELECT delivery_status FROM outbound_messages")).rows[0].delivery_status).toBe("failed");
    expect((await db.query("SELECT reason FROM escalations")).rows[0].reason).toContain("550 no such user");
    mailbox.statuses.set("e1", { status: "delivered" });
    await poller.checkDeliveries();
    expect((await db.query("SELECT delivery_status FROM outbound_messages")).rows[0].delivery_status).toBe("failed");
  });

  describe("booking a call", () => {
    const book = () => createConversation(db, { campaignId, creatorEmail: DAN, context: withSlots });
    const bookingRows = async () => (await db.query("SELECT conversation_id, slot_id, status, notify_status, brief FROM call_bookings ORDER BY created_at")).rows;

    it("books the slot with the reply, invites the creator and briefs the person", async () => {
      await book();
      draft = booked;
      mailbox.add("in-1", { body: "Friday at 11 works, I usually charge £800" });
      await poller.pollInbox();
      await drain();
      while (await worker.sendNextBookingNotice());

      const [row] = await bookingRows();
      expect(row).toMatchObject({ slot_id: "slot-2", status: "booked", notify_status: "sent" });
      expect(row.brief.split("\n")).toHaveLength(5);
      expect(row.brief).toContain("usually charge £800");

      const [reply, notice] = transport.sent;
      expect(reply?.recipient).toBe(DAN);
      expect(reply?.attachments?.[0]?.filename).toBe("invite.ics");
      expect(Buffer.from(reply?.attachments?.[0]?.content as string, "base64").toString()).toContain("DTSTART:20261106T110000Z");
      expect(notice?.recipient).toBe("kieran@example.org");
      expect(notice?.body).toContain(row.brief);
      expect(notice?.idempotencyKey).toMatch(/^booking-/);
    });

    it("gives a slot to one creator, and the other gets a truthful reply with no budget reserved", async () => {
      const danId = await book();
      draft = { ...booked, action: "make_offer", offer_fee_gbp: 300, offer_posts: 2, reply: `${booked.reply} We can offer £300 for the 2 reels.` };
      mailbox.add("dan", { body: "Friday works, I charge £800" });
      await poller.pollInbox();
      const inbound = await db.query<{ id: string }>("SELECT id FROM inbound_messages");

      // Someone else takes the slot after this creator's model has already chosen it.
      const other = await createConversation(db, { campaignId, creatorEmail: "amy@example.com", context: withSlots });
      const amyInbound = await receiveInbound(db, { conversationId: other, externalId: "amy-1", body: "Friday" });
      await db.query("UPDATE inbound_messages SET status = 'done' WHERE id = $1", [amyInbound.id]);
      stub.beforeDraft = async () => {
        await db.query(
          `INSERT INTO call_bookings (conversation_id, inbound_id, human_name, slot_id, slot_label, brief, notify_status) VALUES ($1, $2, 'Kieran', 'slot-2', $3, 'x', 'none')`,
          [other, amyInbound.id, SLOT.label],
        );
      };
      await drain();

      const rows = await bookingRows();
      expect(rows.map((r) => r.conversation_id)).toEqual([other]);
      expect(transport.sent).toHaveLength(1);
      expect(transport.sent[0]?.body).toContain("Friday 6 November at 11am has just gone");
      expect(transport.sent[0]?.body).toContain("Monday 9 November at 2pm");
      expect(transport.sent[0]?.body).toContain("AI");
      expect(transport.sent[0]?.body).not.toContain("£300");
      expect((await db.query("SELECT reserved_gbp FROM campaigns")).rows[0].reserved_gbp).toBe("0.00");
      expect((await db.query("SELECT offer_gbp FROM conversations WHERE id = $1", [danId])).rows[0].offer_gbp).toBe("0.00");
      expect(await count("events WHERE type = 'slot_taken'")).toBe(1);
    });

    it("cannot book two creators into a slot, however the workers race", async () => {
      const ids = await Promise.all([book(), createConversation(db, { campaignId, creatorEmail: "amy@example.com", context: withSlots })]);
      draft = booked;
      await Promise.all(ids.map((id, n) => receiveInbound(db, { conversationId: id, externalId: `race-${n}`, body: "Friday" })));
      await Promise.all([worker.processNextInbound(), worker.processNextInbound()]);
      expect((await bookingRows()).filter((b) => b.status === "booked")).toHaveLength(1);
      expect(await count("outbound_messages")).toBe(2);
    });

    it("moves the booking when a creator changes their mind", async () => {
      await book();
      draft = booked;
      mailbox.add("in-1", {});
      await poller.pollInbox();
      await drain();
      draft = { ...PLAIN, reply: "Done, Kieran will speak to you on Monday 9 November at 2pm.", book_slot_id: "slot-3" };
      mailbox.add("in-2", {});
      await poller.pollInbox();
      await drain();
      const rows = await bookingRows();
      expect(rows.map((r) => [r.slot_id, r.status])).toEqual([["slot-2", "cancelled"], ["slot-3", "booked"]]);
    });

    it("gives the agent the notes from the call", async () => {
      const conversationId = await book();
      draft = booked;
      mailbox.add("in-1", {});
      await poller.pollInbox();
      await drain();
      await db.query("UPDATE call_bookings SET notes = 'Happy with £400'");
      const inbound = await db.query<{ id: string }>("SELECT id FROM inbound_messages");
      const state = await loadConversation(db, conversationId, inbound.rows[0]?.id as string);
      expect(state.context.creator.notes.at(-1)).toContain("Happy with £400");
      expect(state.context.handoff.currentBooking?.slotId).toBe("slot-2");
    });
  });

  it("marks a delivered email and stops checking it", async () => {
    await startConversation();
    mailbox.add("in-1", {});
    await poller.pollInbox();
    await drain();
    mailbox.statuses.set("e1", { status: "delivered", recipients: [{ status: "delivered" }] });
    await poller.checkDeliveries();
    expect((await db.query("SELECT delivery_status FROM outbound_messages")).rows[0].delivery_status).toBe("delivered");
    expect(await count("events WHERE type = 'message_delivered'")).toBe(1);
  });
});
