-- A public demo shares this database, so its rows are marked. Public routes only ever read or
-- change marked rows, and a reset deletes only them.

ALTER TABLE campaigns ADD COLUMN demo boolean NOT NULL DEFAULT false;
ALTER TABLE creators ADD COLUMN demo boolean NOT NULL DEFAULT false;
CREATE INDEX campaigns_demo_idx ON campaigns (id) WHERE demo;
CREATE INDEX creators_demo_idx ON creators (id) WHERE demo;
