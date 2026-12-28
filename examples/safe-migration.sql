-- Safe additive migration example for Cloudflare D1 (SQLite)

CREATE TABLE IF NOT EXISTS item_tags (
  item_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (item_id, tag)
);

ALTER TABLE items ADD COLUMN status TEXT NOT NULL DEFAULT 'active';

CREATE INDEX IF NOT EXISTS idx_items_status_created
  ON items (status, created_at DESC);

-- Safe upsert preserving omitted columns
INSERT INTO items (id, title, updated_at)
VALUES ('demo-1', 'Sample Title', 1735400000)
ON CONFLICT(id) DO UPDATE SET
  title = excluded.title,
  updated_at = excluded.updated_at;

-- Targeted delete with explicit WHERE clause
DELETE FROM sessions WHERE expires_at < 1735400000;
