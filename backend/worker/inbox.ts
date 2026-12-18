import { setTimeout as sleep } from "node:timers/promises";
import { simpleParser } from "mailparser";
import { withTransaction, type Db } from "../db/pool.js";
import type { MailboxClient, MailboxMessage } from "./sendcomms.js";
import { receiveInbound, recordEvent } from "./store.js";

const MAX_BODY_CHARS = 50_000;
const MAX_PAGES = 20;
const DELIVERY_CHECK_MS = 30_000;
const DELIVERY_FAILED = /bounce|fail|reject|complain/i;

/** Unfolded headers from a raw message, keyed by lower-case name. A name can appear more than once. */
export function parseHeaders(raw: string): Map<string, string[]> {
  const block = raw.split(/\r?\n\r?\n/, 1)[0] ?? "";
  const headers = new Map<string, string[]>();
  for (const line of block.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    headers.set(name, [...(headers.get(name) ?? []), line.slice(colon + 1).trim()]);
  }
  return headers;
}

/**
 * The sender from the From header. DMARC is judged against this header, while SendComms' "from"
 * field holds the envelope sender, which an attacker can set freely. Anything but exactly one
 * address gives null, because the DMARC result would not clearly apply to it.
 */
export function headerSender(headers: Map<string, string[]>): string | null {
  const values = headers.get("from") ?? [];
  if (values.length !== 1) return null;
  const unquoted = (values[0] as string).replace(/"(?:[^"\\]|\\.)*"/g, "");
  if (unquoted.split(",").length !== 1) return null;
  const address = (/<([^<>\s]+@[^<>\s]+)>/.exec(unquoted)?.[1] ?? /^\s*([^<>\s]+@[^<>\s]+)\s*$/.exec(unquoted)?.[1])?.toLowerCase();
  return address ?? null;
}

/** Answering an out-of-office or a bounce can start a loop with another machine. */
export function isAutomated(headers: Map<string, string[]>, from: string): boolean {
  const first = (name: string) => (headers.get(name)?.[0] ?? "").toLowerCase();
  if (/^(mailer-daemon|postmaster)@/i.test(from)) return true;
  if (["list-id", "list-unsubscribe", "x-autoreply", "x-autorespond"].some((name) => headers.has(name))) return true;
  if (/bulk|junk|list/.test(first("precedence"))) return true;
  const autoSubmitted = first("auto-submitted");
  return autoSubmitted !== "" && !autoSubmitted.startsWith("no");
}

/** Keeps only what the creator just wrote. The earlier messages are already in our database. */
export function stripQuotedReply(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  const cut = normalized.search(/^(On\b[^\n]*(\n[^\n]*)?\bwrote:\s*$|-{2,}\s*Original Message\s*-{2,}|-{2,}\s*Forwarded message\s*-{2,}|From: .*\n(Sent|Date): )/im);
  const kept = cut === -1 ? normalized : normalized.slice(0, cut);
  return kept.split("\n").filter((line) => !line.startsWith(">")).join("\n").trim().slice(0, MAX_BODY_CHARS);
}

function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}

export class MailPoller {
  private lastDeliveryCheck = 0;

  constructor(
    private readonly db: Db,
    private readonly client: MailboxClient,
    private readonly address: string,
  ) {}

  /** Handles everything new in the mailbox, oldest first. Returns how many messages it handled. */
  async pollInbox(): Promise<number> {
    const unseen = await this.collectUnseen();
    for (const message of unseen.reverse()) {
      const outcome = await this.ingest(message);
      await this.db.query("INSERT INTO mail_seen (provider_id, outcome) VALUES ($1, $2) ON CONFLICT DO NOTHING", [message.id, outcome]);
    }
    return unseen.length;
  }

  // Reads until a whole page is already known, rather than stopping at the first known message, so
  // a message indexed slightly out of order is still picked up.
  private async collectUnseen(): Promise<MailboxMessage[]> {
    const unseen: MailboxMessage[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { messages, next_cursor } = await this.client.listMessages(this.address, cursor);
      const { rows } = await this.db.query<{ provider_id: string }>("SELECT provider_id FROM mail_seen WHERE provider_id = ANY($1)", [messages.map((m) => m.id)]);
      const seen = new Set(rows.map((r) => r.provider_id));
      const fresh = messages.filter((m) => !seen.has(m.id));
      unseen.push(...fresh);
      if (fresh.length === 0 || !next_cursor) break;
      cursor = next_cursor;
    }
    return unseen;
  }

  private async ingest(message: MailboxMessage): Promise<string> {
    if (message.direction === "sent") return "own_message";

    // The JSON has no headers, and machines are spotted by headers. Its text and html also garble
    // UTF-8 sent as quoted-printable ("£" arrives as "Â£"), so the body comes from here as well.
    const raw = await this.client.rawMessage(this.address, message.id);
    const headers = parseHeaders(raw);
    const from = headerSender(headers);
    const ignore = async (outcome: string): Promise<string> => {
      await recordEvent(this.db, { type: "inbound_ignored", data: { providerId: message.id, from, outcome } });
      return outcome;
    };

    if (!from) return ignore("no_single_sender");
    if (from === this.address.toLowerCase()) return "own_message";
    if (isAutomated(headers, from)) return ignore("automated");
    // Null means SendComms could not tie the mail to the sender's domain, so a forgery looks like this.
    if (message.dmarc !== "pass") return ignore("failed_authentication");

    // Only people we are negotiating with get a reply, and never about mail from before that began.
    const match = await this.db.query<{ id: string }>(
      `SELECT id FROM conversations
       WHERE lower(creator_email) = $1 AND created_at <= $2
       ORDER BY (thread_id IS NOT DISTINCT FROM $3) DESC, created_at DESC LIMIT 1`,
      [from, message.received_at, message.thread_id ?? null],
    );
    const conversation = match.rows[0];
    if (!conversation) return ignore("no_conversation");

    const parsed = await simpleParser(raw);
    const body = stripQuotedReply(parsed.text ?? htmlToText(parsed.html || ""));
    if (!body) return ignore("empty");

    const { created } = await receiveInbound(this.db, {
      conversationId: conversation.id,
      externalId: message.id,
      body,
      subject: message.subject ?? null,
      rfcMessageId: message.message_id ?? null,
      rfcReferences: message.references ?? null,
      threadId: message.thread_id ?? null,
    });
    return created ? "queued" : "duplicate";
  }

  /** "Sent" only means SendComms accepted it. This finds out whether it arrived. */
  async checkDeliveries(): Promise<void> {
    const { rows } = await this.db.query<{ id: string; conversation_id: string; inbound_id: string | null; action_id: string | null; provider_id: string }>(
      `SELECT id, conversation_id, inbound_id, action_id, provider_id FROM outbound_messages
       WHERE status = 'sent' AND provider_id IS NOT NULL AND sent_at > now() - interval '3 days'
         AND (delivery_status IS NULL OR delivery_status NOT IN ('delivered','failed'))
       ORDER BY sent_at LIMIT 25`,
    );
    for (const row of rows) {
      const status = await this.client.emailStatus(row.provider_id);
      const recipient = status.recipients?.[0];
      const current = recipient?.status ?? status.status;
      const failed = DELIVERY_FAILED.test(current);
      await withTransaction(this.db, async (client) => {
        await client.query("UPDATE outbound_messages SET delivery_status = $2 WHERE id = $1", [row.id, failed ? "failed" : current]);
        if (current === "delivered") await recordEvent(client, { type: "message_delivered", conversationId: row.conversation_id, data: { outboundId: row.id } });
        if (!failed) return;
        const reason = `The email could not be delivered: ${recipient?.detail ?? current}`.slice(0, 500);
        await client.query("INSERT INTO escalations (conversation_id, inbound_id, action_id, reason) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [row.conversation_id, row.inbound_id, row.action_id, reason]);
        await recordEvent(client, { type: "delivery_failed", conversationId: row.conversation_id, data: { outboundId: row.id, status: current } });
      });
    }
  }

  async tick(): Promise<void> {
    await this.pollInbox();
    if (Date.now() - this.lastDeliveryCheck >= DELIVERY_CHECK_MS) {
      this.lastDeliveryCheck = Date.now();
      await this.checkDeliveries();
    }
  }
}

/** Polling always runs, so a missed webhook only costs a few seconds. wake() checks straight away. */
export function runMailPoller(poller: MailPoller, options: { intervalMs: number; onError: (err: unknown) => void }): { stop: () => Promise<void>; wake: () => void } {
  const stopped = new AbortController();
  let nap = new AbortController();
  const loop = (async () => {
    while (!stopped.signal.aborted) {
      await poller.tick().catch(options.onError);
      nap = new AbortController();
      await sleep(options.intervalMs, undefined, { signal: AbortSignal.any([stopped.signal, nap.signal]) }).catch(() => {});
    }
  })();
  return {
    stop: async () => {
      stopped.abort();
      await loop;
    },
    wake: () => nap.abort(),
  };
}
