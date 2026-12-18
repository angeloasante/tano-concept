import type { Db } from "../db/pool.js";

export type OutgoingMail = {
  idempotencyKey: string;
  recipient: string;
  body: string;
  subject?: string;
  /** The Message-ID being answered and the chain before it, so the reply lands in the same thread. */
  inReplyTo?: string | null;
  references?: string | null;
  attachments?: { filename: string; content: string; contentType: string }[];
};

export type SentMail = { providerId?: string; messageId?: string; replayed?: boolean };

/** Retrying cannot help, for example a malformed address. A person needs to look at it. */
export class PermanentSendError extends Error {}

export function replySubject(subject: string | null | undefined): string {
  const trimmed = subject?.trim();
  if (!trimmed) return "Re: Your message";
  return /^re:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

export interface MailTransport {
  send(mail: OutgoingMail): Promise<SentMail>;
  wasDelivered(idempotencyKey: string): Promise<boolean>;
}

export class SimulatedMailTransport implements MailTransport {
  constructor(private readonly db: Db) {}

  async send(mail: OutgoingMail): Promise<SentMail> {
    await this.db.query(
      "INSERT INTO simulated_mailbox (idempotency_key, recipient, body) VALUES ($1, $2, $3)",
      [mail.idempotencyKey, mail.recipient, mail.body],
    );
    return {};
  }

  async wasDelivered(idempotencyKey: string): Promise<boolean> {
    const { rowCount } = await this.db.query("SELECT 1 FROM simulated_mailbox WHERE idempotency_key = $1", [idempotencyKey]);
    return rowCount === 1;
  }
}

/**
 * Stands in until the real mailbox has answered. Sends fail in a way the queue retries, so during a
 * mailbox outage mail waits rather than being lost, and nothing is ever marked sent.
 */
export class DeferredMailTransport implements MailTransport {
  private inner: MailTransport | null = null;

  connect(transport: MailTransport): void {
    this.inner = transport;
  }

  private connected(): MailTransport {
    if (!this.inner) throw new Error("The mailbox has not connected yet");
    return this.inner;
  }

  async send(mail: OutgoingMail): Promise<SentMail> {
    return this.connected().send(mail);
  }

  async wasDelivered(idempotencyKey: string): Promise<boolean> {
    return this.connected().wasDelivered(idempotencyKey);
  }
}
