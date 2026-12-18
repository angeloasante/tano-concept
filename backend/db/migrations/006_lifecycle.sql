-- The affiliate cycle: the agent starts contact on its own, so it needs a schedule that survives
-- restarts, results to react to, rules for rewards, and records of consent.

ALTER TABLE campaigns
  -- Tiers, the ambassador threshold and the trending test. Demo values, set per campaign.
  ADD COLUMN rules jsonb NOT NULL DEFAULT '{
    "tiers": [{"tier": 1, "commissionPct": 10, "fromSales": 0}, {"tier": 2, "commissionPct": 12, "fromSales": 25}],
    "ambassador": {"minDeals": 3, "minSales": 150, "retainerGBP": 400, "postsPerMonth": 2},
    "trending": {"minSales": 20, "multiple": 3}
  }',
  ADD COLUMN posts_due_at timestamptz,
  -- What a new conversation for this campaign is about. With it set, past creators can be invited back.
  ADD COLUMN brief jsonb,
  ADD COLUMN open boolean NOT NULL DEFAULT false;

ALTER TABLE creators
  ADD COLUMN tier int NOT NULL DEFAULT 1,
  ADD COLUMN phone text,
  -- Set only when the creator gave a number and asked or agreed to be rung. Never from the summary.
  ADD COLUMN call_consent_at timestamptz,
  ADD COLUMN opted_out_at timestamptz,
  ADD COLUMN ambassador_at timestamptz;

ALTER TABLE creator_deals
  ADD COLUMN discount_code text,
  ADD COLUMN post_url text,
  ADD COLUMN posted_at timestamptz;

-- Daily figures for a deal, from a sales feed. Cumulative, so "the last 48 hours" is a subtraction.
CREATE TABLE deal_performance (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  deal_id     uuid NOT NULL REFERENCES creator_deals(id),
  at          timestamptz NOT NULL DEFAULT now(),
  views       int,
  sales_total int NOT NULL CHECK (sales_total >= 0),
  source      text NOT NULL CHECK (source IN ('feed','operator','seeded'))
);
CREATE INDEX deal_performance_deal_idx ON deal_performance (deal_id, at);

-- Everything the agent does without being asked. The key makes an action impossible to schedule
-- twice, however often the planner runs.
CREATE TABLE scheduled_actions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  creator_id      uuid NOT NULL REFERENCES creators(id),
  conversation_id uuid REFERENCES conversations(id),
  kind            text NOT NULL,
  channel         text NOT NULL CHECK (channel IN ('email','call','none')),
  dedupe_key      text NOT NULL UNIQUE,
  due_at          timestamptz NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','cancelled','escalated','failed')),
  reason          text NOT NULL,
  data            jsonb NOT NULL DEFAULT '{}',
  failures        int NOT NULL DEFAULT 0,
  lease_until     timestamptz,
  outcome         text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  done_at         timestamptz
);
CREATE INDEX scheduled_actions_due_idx ON scheduled_actions (due_at) WHERE status IN ('pending','running');
CREATE INDEX scheduled_actions_creator_idx ON scheduled_actions (creator_id, done_at);

-- Money that recurs goes to a person first. One proposal of each kind per creator, ever.
CREATE TABLE approvals (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  creator_id  uuid NOT NULL REFERENCES creators(id),
  kind        text NOT NULL,
  proposal    jsonb NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined')),
  decided_by  text,
  decided_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (creator_id, kind)
);

-- An email the agent starts belongs to an action instead of an incoming message.
ALTER TABLE outbound_messages
  ALTER COLUMN inbound_id DROP NOT NULL,
  ADD COLUMN action_id uuid UNIQUE REFERENCES scheduled_actions(id),
  ADD COLUMN subject text,
  ADD CONSTRAINT outbound_has_cause CHECK (inbound_id IS NOT NULL OR action_id IS NOT NULL);

ALTER TABLE escalations
  ALTER COLUMN inbound_id DROP NOT NULL,
  ADD COLUMN action_id uuid UNIQUE REFERENCES scheduled_actions(id),
  ADD CONSTRAINT escalation_has_cause CHECK (inbound_id IS NOT NULL OR action_id IS NOT NULL);

ALTER TABLE voice_calls
  ADD COLUMN action_id uuid REFERENCES scheduled_actions(id),
  -- Why the agent is ringing, written by code, so the call knows its job.
  ADD COLUMN purpose jsonb;
