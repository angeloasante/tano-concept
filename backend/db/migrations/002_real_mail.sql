-- Real email: threading details, what the provider assigned, and whether a send ever arrived.

ALTER TABLE conversations ADD COLUMN thread_id text;
CREATE INDEX conversations_creator_idx ON conversations (lower(creator_email), created_at);

ALTER TABLE inbound_messages
  ADD COLUMN subject text,
  ADD COLUMN rfc_message_id text;

ALTER TABLE outbound_messages
  ADD COLUMN provider_id text,
  ADD COLUMN provider_message_id text,
  ADD COLUMN delivery_status text,
  ADD COLUMN last_error text,
  DROP CONSTRAINT outbound_messages_status_check,
  ADD CONSTRAINT outbound_messages_status_check CHECK (status IN ('pending','sending','sent','failed'));
CREATE INDEX outbound_delivery_idx ON outbound_messages (sent_at) WHERE provider_id IS NOT NULL AND status = 'sent';

-- Every mailbox message we have dealt with, including those we chose not to answer.
CREATE TABLE mail_seen (
  provider_id text PRIMARY KEY,
  outcome     text NOT NULL,
  seen_at     timestamptz NOT NULL DEFAULT now()
);
