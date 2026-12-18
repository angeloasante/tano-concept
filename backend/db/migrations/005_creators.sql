-- One record per creator per brand. A brand must never see what another brand paid the same person,
-- so memory is only ever reached through this row.

CREATE TABLE creators (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand              text NOT NULL,
  email              text NOT NULL,
  handle             text NOT NULL,
  name               text NOT NULL,
  -- Written by a model, so it is background only. Fees, sales and dates come from creator_deals.
  summary            jsonb,
  summary_at         timestamptz,
  summary_attempt_at timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX creators_brand_email ON creators (lower(brand), lower(email));

ALTER TABLE conversations ADD COLUMN creator_id uuid REFERENCES creators(id);

INSERT INTO creators (brand, email, handle, name)
SELECT DISTINCT ON (lower(camp.brand), lower(c.creator_email))
  camp.brand, c.creator_email, c.context->'creator'->>'handle', c.context->'creator'->>'name'
FROM conversations c JOIN campaigns camp ON camp.id = c.campaign_id
ORDER BY lower(camp.brand), lower(c.creator_email), c.created_at DESC;

UPDATE conversations c SET creator_id = cr.id
FROM campaigns camp, creators cr
WHERE camp.id = c.campaign_id AND lower(cr.brand) = lower(camp.brand) AND lower(cr.email) = lower(c.creator_email);

ALTER TABLE conversations ALTER COLUMN creator_id SET NOT NULL;
CREATE INDEX conversations_creator_id_idx ON conversations (creator_id);

CREATE TABLE creator_deals (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  creator_id      uuid NOT NULL REFERENCES creators(id),
  -- Empty for a past deal the brand told us about, which has no conversation here.
  conversation_id uuid UNIQUE REFERENCES conversations(id),
  campaign_name   text NOT NULL,
  status          text NOT NULL CHECK (status IN ('offered','agreed','declined','completed')),
  fee_gbp         numeric(12,2) NOT NULL CHECK (fee_gbp >= 0),
  commission_pct  numeric(5,2),
  posts           int,
  sales           int,
  paid_gbp        numeric(12,2),
  -- agent: from a guarded conversation. imported: given by the brand. operator: typed in by a person.
  -- seeded: sample data for a demo, which the card labels as such.
  source          text NOT NULL CHECK (source IN ('agent','imported','operator','seeded')),
  agreed_at       timestamptz,
  completed_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX creator_deals_creator_idx ON creator_deals (creator_id);
CREATE UNIQUE INDEX creator_deals_one_past_campaign ON creator_deals (creator_id, lower(campaign_name)) WHERE conversation_id IS NULL;

-- All the data so far came from demo fixtures, so its past deals are marked as sample data.
INSERT INTO creator_deals (creator_id, campaign_name, status, fee_gbp, commission_pct, posts, sales, paid_gbp, source, agreed_at, completed_at)
SELECT c.creator_id, deal->>'campaign', 'completed', (deal->>'feeGBP')::numeric, (deal->>'commissionPct')::numeric, (deal->>'posts')::int, (deal->>'sales')::int, (deal->>'feeGBP')::numeric, 'seeded', (deal->>'date')::timestamptz, (deal->>'date')::timestamptz
FROM conversations c, jsonb_array_elements(c.context->'history') deal
ON CONFLICT (creator_id, lower(campaign_name)) WHERE conversation_id IS NULL DO NOTHING;

INSERT INTO creator_deals (creator_id, conversation_id, campaign_name, status, fee_gbp, source)
SELECT c.creator_id, c.id, camp.name, 'offered', c.offer_gbp, 'agent'
FROM conversations c JOIN campaigns camp ON camp.id = c.campaign_id
WHERE c.offer_gbp > 0;
