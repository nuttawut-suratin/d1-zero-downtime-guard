-- Common destructive SQL traps generated accidentally during refactors

DROP TABLE legacy_orders;

ALTER TABLE users DROP COLUMN phone;

INSERT OR REPLACE INTO users (id, display_name)
VALUES ('u-1', 'Updated Name');

DELETE FROM audit_logs;

ALTER TABLE users ADD COLUMN role TEXT NOT NULL;
