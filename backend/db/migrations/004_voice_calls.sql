-- A disclosed AI phone call. The unique index stops two calls to one creator at once, and a call
-- in 'placing' is never dialled again, because a second ring is worse than a missed one.

CREATE TABLE voice_calls (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  uuid NOT NULL REFERENCES conversations(id),
  to_number        text NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','placing','live','ended','failed')),
  -- A probe measures speed, so it sends no recap email.
  recap            boolean NOT NULL DEFAULT true,
  provider_call_id text,
  ended_reason     text,
  transcript       jsonb,
  turns            jsonb,
  metrics          jsonb,
  audit            jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  placing_at       timestamptz,
  ended_at         timestamptz
);
CREATE UNIQUE INDEX voice_calls_one_active ON voice_calls (conversation_id) WHERE status IN ('pending','placing','live');
CREATE INDEX voice_calls_ready_idx ON voice_calls (created_at) WHERE status IN ('pending','placing','live');

-- A finished call enters the email queue like a message, so its recap gets the full guard.
ALTER TABLE inbound_messages ADD COLUMN source text NOT NULL DEFAULT 'email' CHECK (source IN ('email','call'));
