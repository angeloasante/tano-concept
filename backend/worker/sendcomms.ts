import { z } from "zod";
import { PermanentSendError, type MailTransport, type OutgoingMail, type SentMail } from "./mail.js";

const API_URL = "https://mail.sendcomms.com:4100";
const TIMEOUT_MS = 20_000;
const MAX_REFERENCES = 10;
const MESSAGE_ID = /^<[^<>\s]+>$/;

const SendResponse = z.object({ id: z.string(), message_id: z.string().optional(), idempotent_replay: z.boolean().optional() });
const MeResponse = z.object({ address: z.string() });
const MessageSchema = z.object({
  id: z.string(),
  subject: z.string().nullish(),
  message_id: z.string().nullish(),
  references: z.string().nullish(),
  thread_id: z.string().nullish(),
  direction: z.string().nullish(),
  spf: z.string().nullish(),
  dkim: z.string().nullish(),
  dmarc: z.string().nullish(),
  received_at: z.string(),
});
// The cursor only appears once a mailbox has more than one page, and SendComms sends it as a number.
// Accepting only a string stopped the poller reading any mail once the mailbox passed 50 messages.
const ListResponse = z.object({
  messages: z.array(MessageSchema),
  next_cursor: z.union([z.string(), z.number()]).nullish().transform((cursor) => (cursor === null || cursor === undefined ? cursor : String(cursor))),
});
const StatusResponse = z.object({ status: z.string(), recipients: z.array(z.object({ status: z.string(), detail: z.string().nullish() })).optional() });

export type MailboxMessage = z.infer<typeof MessageSchema>;
export type MessagePage = z.infer<typeof ListResponse>;
export type DeliveryStatus = z.infer<typeof StatusResponse>;

export class SendCommsError extends Error {
  constructor(readonly status: number, message: string) {
    super(`SendComms returned ${status}: ${message}`);
  }
}

/** What the inbox poller needs, so tests can supply a mailbox without a network. */
export interface MailboxClient {
  listMessages(address: string, cursor?: string): Promise<MessagePage>;
  rawMessage(address: string, id: string): Promise<string>;
  emailStatus(id: string): Promise<DeliveryStatus>;
}

export class SendCommsClient implements MailboxClient {
  constructor(
    private readonly token: string,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly baseUrl: string = API_URL,
  ) {}

  private async request(path: string, init: { method?: string; body?: unknown; idempotencyKey?: string } = {}): Promise<string> {
    const res = await this.fetchFn(this.baseUrl + path, {
      method: init.method ?? "GET",
      headers: {
        "X-Api-Key": this.token,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.idempotencyKey ? { "Idempotency-Key": init.idempotencyKey } : {}),
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) throw new SendCommsError(res.status, text.slice(0, 300));
    return text;
  }

  async me(): Promise<string> {
    return MeResponse.parse(JSON.parse(await this.request("/v1/me"))).address;
  }

  async send(input: { from: string; to: string; subject: string; text: string; inReplyTo?: string | null; references?: string | null; attachments?: OutgoingMail["attachments"]; idempotencyKey: string }): Promise<z.infer<typeof SendResponse>> {
    // These IDs come from the sender's email, so they have to look like IDs before going in a header.
    const parent = input.inReplyTo && MESSAGE_ID.test(input.inReplyTo) ? input.inReplyTo : null;
    const chain = (input.references ?? "").split(/\s+/).filter((id) => MESSAGE_ID.test(id)).slice(-MAX_REFERENCES);
    const body = {
      from: input.from,
      to: input.to,
      subject: input.subject,
      text: input.text,
      idempotency_key: input.idempotencyKey,
      ...(parent ? { in_reply_to: parent, references: [...chain, parent].join(" ") } : {}),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    };
    return SendResponse.parse(JSON.parse(await this.request("/v1/emails", { method: "POST", body, idempotencyKey: input.idempotencyKey })));
  }

  async listMessages(address: string, cursor?: string): Promise<MessagePage> {
    const query = new URLSearchParams({ limit: "50", ...(cursor ? { cursor } : {}) });
    return ListResponse.parse(JSON.parse(await this.request(`/v1/mailboxes/${encodeURIComponent(address)}/messages?${query}`)));
  }

  rawMessage(address: string, id: string): Promise<string> {
    return this.request(`/v1/mailboxes/${encodeURIComponent(address)}/messages/${encodeURIComponent(id)}/raw`);
  }

  async emailStatus(id: string): Promise<DeliveryStatus> {
    return StatusResponse.parse(JSON.parse(await this.request(`/v1/emails/${encodeURIComponent(id)}`)));
  }
}

/** Entries are full addresses or "@domain", and "*" allows everyone. */
export function isAllowedRecipient(allowed: readonly string[], recipient: string): boolean {
  const address = recipient.trim().toLowerCase();
  return allowed.some((entry) => {
    const rule = entry.trim().toLowerCase();
    return rule === "*" || rule === address || (rule.startsWith("@") && address.endsWith(rule));
  });
}

export class SendCommsMailTransport implements MailTransport {
  constructor(
    private readonly client: SendCommsClient,
    private readonly from: string,
    private readonly allowedRecipients: readonly string[],
  ) {}

  async send(mail: OutgoingMail): Promise<SentMail> {
    if (!isAllowedRecipient(this.allowedRecipients, mail.recipient)) {
      throw new PermanentSendError(`${mail.recipient} is not in MAIL_ALLOWED_RECIPIENTS`);
    }
    try {
      const sent = await this.client.send({
        from: this.from,
        to: mail.recipient,
        subject: mail.subject ?? "Your message",
        text: mail.body,
        inReplyTo: mail.inReplyTo ?? null,
        references: mail.references ?? null,
        ...(mail.attachments ? { attachments: mail.attachments } : {}),
        idempotencyKey: mail.idempotencyKey,
      });
      return { providerId: sent.id, ...(sent.message_id ? { messageId: sent.message_id } : {}), replayed: sent.idempotent_replay === true };
    } catch (err) {
      // A bad request will fail the same way every time. A bad token or an outage can be fixed, so
      // those keep retrying and the message goes out once they are.
      if (err instanceof SendCommsError && [400, 413, 422].includes(err.status)) throw new PermanentSendError(err.message);
      throw err;
    }
  }

  /** Retrying with the same idempotency key returns the first result, so a retry cannot double-send. */
  async wasDelivered(): Promise<boolean> {
    return false;
  }
}
