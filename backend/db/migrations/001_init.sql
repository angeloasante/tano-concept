-- Tables live in a private schema, so Supabase's public REST API never exposes them.

CREATE TABLE campaigns (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand        text NOT NULL,
  name         text NOT NULL,
  budget_gbp   numeric(12,2) NOT NULL CHECK (budget_gbp >= 0),
  reserved_gbp numeric(12,2) NOT NULL DEFAULT 0 CHECK (reserved_gbp >= 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- The last line of defence against overspending, however the code above it behaves.
  CHECK (reserved_gbp <= budget_gbp)
);

CREATE TABLE conversations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id  uuid NOT NULL REFERENCES campaigns(id),
  creator_email text NOT NULL,
  context      jsonb NOT NULL,
  pinned_model text,
  offer_gbp    numeric(12,2) NOT NULL DEFAULT 0 CHECK (offer_gbp >= 0),
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE inbound_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  -- The provider's message ID. Duplicate webhooks hit this constraint and do nothing.
  external_id     text NOT NULL UNIQUE,
  body            text NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','done','failed')),
  failures        int NOT NULL DEFAULT 0,
  holds           int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claim_token     uuid,
  lease_until     timestamptz,
  last_error      text,
  received_at     timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz
);
CREATE INDEX inbound_ready_idx ON inbound_messages (received_at) WHERE status IN ('pending','processing');
CREATE INDEX inbound_conversation_idx ON inbound_messages (conversation_id, received_at);

CREATE TABLE outbound_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  -- One reply per inbound message, even if a stale worker finishes late.
  inbound_id      uuid NOT NULL UNIQUE REFERENCES inbound_messages(id),
  body            text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('reply','holding')),
  model           text,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent')),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_until     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz
);
CREATE INDEX outbound_ready_idx ON outbound_messages (created_at) WHERE status <> 'sent';

CREATE TABLE escalations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  inbound_id      uuid NOT NULL UNIQUE REFERENCES inbound_messages(id),
  reason          text NOT NULL,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- Append-only record of everything that happened. Dashboards and reports read from here.
CREATE TABLE events (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at              timestamptz NOT NULL DEFAULT now(),
  type            text NOT NULL,
  conversation_id uuid,
  data            jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX events_conversation_idx ON events (conversation_id, id);

-- Stands in for Gmail. Its unique key shows whether any message was ever delivered twice.
CREATE TABLE simulated_mailbox (
  idempotency_key text PRIMARY KEY,
  recipient       text NOT NULL,
  body            text NOT NULL,
  delivered_at    timestamptz NOT NULL DEFAULT now()
);
