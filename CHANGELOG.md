# Changelog

All notable changes to `d1-zero-downtime-guard` are documented in this file.

## v1.1.0 — 2026-12-31

### Added
- **Tracked row-key & column invariant checks** (`src/invariant-guard.mjs`, `snapshot-invariants`, `check-invariants`):
  - Detects `MISSING_TABLE`, `MISSING_ROW_KEY` (catches equal-count row substitutions such as `[A, B] -> [A, C]`), and `COLUMN_CHANGED` (catches silent column resets such as `plan_tier: "pro" -> "free"`).
  - Allows extra new rows added after deployment.
  - Supports `--hash` mode using Node's built-in `node:crypto` SHA-256 (`sha256:<hex>`) so snapshots avoid storing plaintext column values.
  - Validates table, key column, and tracked column identifiers strictly (`^[A-Za-z_][A-Za-z0-9_]*$`) and safely escapes SQL string literals when querying via Wrangler.
- Synthetic example fixtures: `examples/invariants-before.json` and `examples/invariants-after-substitution.json`.
- Expanded `node:test` suite from `12` to `19` tests and added invariant self-check to GitHub Actions CI.

### Scope Note
- `check-invariants` verifies **only** the explicit row keys and columns listed in the snapshot. It does not check untracked rows, full table contents, or uptime.

## v1.0.0 — 2026-12-29

### Added
- Initial zero-dependency MIT CLI with `scan-sql`, `snapshot`, `verify`, and `smoke` commands.
- SQL pattern scanner covering `NO_DROP_TABLE`, `NO_DROP_COLUMN`, `NO_TRUNCATE`, `NO_UNBOUNDED_DELETE`, `NO_INSERT_OR_REPLACE`, `NO_DESTRUCTIVE_PRAGMA`, and `ADD_COLUMN_NOT_NULL_NO_DEFAULT`.
- Row-count snapshot/verify guard (`afterCount >= beforeCount`) and point-in-time HTTP smoke check.
- Unit and CLI end-to-end test suite (`12` tests) with GitHub Actions CI on Node 20 and 22.
