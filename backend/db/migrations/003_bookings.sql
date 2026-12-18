-- A call with a person, booked when a creator picks a slot. The two unique indexes are what stop a
-- double booking, whichever workers are running.

CREATE TABLE call_bookings (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  inbound_id      uuid NOT NULL REFERENCES inbound_messages(id),
  human_name      text NOT NULL,
  human_email     text,
  slot_id         text NOT NULL,
  slot_label      text NOT NULL,
  starts_at       timestamptz,
  brief           text NOT NULL,
  status          text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','cancelled')),
  notes           text,
  notes_at        timestamptz,
  -- Whether the person taking the call has been told. 'none' means no address was given.
  notify_status   text NOT NULL CHECK (notify_status IN ('pending','sent','failed','none')),
  next_notify_at  timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  cancelled_at    timestamptz
);
CREATE UNIQUE INDEX bookings_one_per_slot ON call_bookings (lower(human_name), slot_id) WHERE status = 'booked';
CREATE UNIQUE INDEX bookings_one_per_conversation ON call_bookings (conversation_id) WHERE status = 'booked';
CREATE INDEX bookings_inbound_idx ON call_bookings (inbound_id);
CREATE INDEX bookings_notify_idx ON call_bookings (next_notify_at) WHERE notify_status = 'pending';

ALTER TABLE inbound_messages ADD COLUMN rfc_references text;
