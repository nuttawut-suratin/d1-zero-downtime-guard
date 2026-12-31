# d1-zero-downtime-guard

**Zero-dependency CLI for Cloudflare D1 migrations.**

**Flags selected risky SQL patterns, detects net row-count decreases, and verifies tracked row keys and column invariants. It does not verify untracked rows, full table contents, or uptime.**

Built for fast-shipping, AI-assisted engineering workflows where catching common migration mistakes early saves time and prevents avoidable incidents.

---

## Why This Exists

AI coding tools can write migrations quickly, and they frequently reach for SQL patterns that carry real data-loss risk on live SQLite/D1 databases:

- Rewriting rows with **`INSERT OR REPLACE`**, which deletes the existing row first, wipes omitted columns, and can trigger `ON DELETE CASCADE`.
- Running **`ALTER TABLE ... DROP COLUMN`** or **`DROP TABLE`** before running Workers stop referencing them.
- Shipping **`DELETE FROM table`** without a `WHERE` clause or **`ADD COLUMN ... NOT NULL`** without a `DEFAULT`.

`d1-zero-downtime-guard` adds a lightweight, 1-command check to your local deploy script or CI pipeline — with **zero runtime dependencies**.

---

## Quickstart (10 Seconds)

Requires **Node.js >= 18**. (`snapshot` and `verify --db` also use `wrangler` if querying D1 directly.)

```bash
git clone https://github.com/nuttawut-suratin/d1-zero-downtime-guard.git
cd d1-zero-downtime-guard

# Pass: safe additive migration (exit 0)
node bin/d1-guard.mjs scan-sql examples/safe-migration.sql

# Fail: flags risky SQL patterns with exact line numbers (exit 1)
node bin/d1-guard.mjs scan-sql examples/dangerous-migration.sql

# Pass: synthetic invariant baseline matches itself (exit 0)
node bin/d1-guard.mjs check-invariants \
  --before examples/invariants-before.json \
  --after examples/invariants-before.json

# Fail: catches equal-count row swap ([A, B] -> [A, C]) + silent column reset (exit 1)
node bin/d1-guard.mjs check-invariants \
  --before examples/invariants-before.json \
  --after examples/invariants-after-substitution.json
```

---

## Commands

### 1. `scan-sql` — Static Migration Pattern Scan

Scans a single `.sql` file or recursively scans a `migrations/` directory. Comments and string literals are ignored to reduce false positives.

```bash
node bin/d1-guard.mjs scan-sql ./migrations
node bin/d1-guard.mjs scan-sql ./migrations --strict --json
node bin/d1-guard.mjs scan-sql ./migrations --allow-replace=cache_entries,ephemeral_state
```

Inline suppression is also supported per line:

```sql
INSERT OR REPLACE INTO cache_entries (k, v) VALUES ('a', '1'); -- d1-guard-ignore: NO_INSERT_OR_REPLACE
```

### 2. `snapshot` — Capture Pre-Deploy Row Counts

Records exact `COUNT(*)` values for critical tables before applying migrations or deploying. Table names are strictly validated (`^[A-Za-z_][A-Za-z0-9_]*$`) and passed via safe argument arrays.

```bash
node bin/d1-guard.mjs snapshot \
  --db my-database \
  --tables users,orders,subscriptions \
  --remote \
  --out .d1-guard-snapshot.json
```

### 3. `verify` — Detect Net Row-Count Decreases After Deploy

Compares live row counts (or a JSON file with `--after-file`) against your pre-deploy snapshot and fails if any tracked table has a lower net count or is missing (`afterCount < beforeCount`).

```bash
node bin/d1-guard.mjs verify --snapshot .d1-guard-snapshot.json --remote
# Or compare against a JSON file (useful in tests / custom pipelines)
node bin/d1-guard.mjs verify --snapshot before.json --after-file after.json --json
```

### 4. `snapshot-invariants` — Capture Tracked Row Keys & Columns (`v1.1.0`)

Snapshots explicit tracked row keys and selected columns before deploy so you can catch equal-count row replacements (`[A, B] → [A, C]`) and silent column resets (e.g., `plan_tier: "pro" → "free"`). Add `--hash` to store `sha256:<hex>` digests instead of plaintext values.

```bash
node bin/d1-guard.mjs snapshot-invariants \
  --db my-database \
  --table user_profiles \
  --key-col user_id \
  --keys u-demo-1,u-demo-2 \
  --cols plan_tier,status \
  --hash \
  --remote \
  --out .d1-guard-invariants.json
```

All table, key-column, and column identifiers are strictly validated (`^[A-Za-z_][A-Za-z0-9_]*$`), and string key literals are safely escaped without shell interpolation.

### 5. `check-invariants` — Verify Tracked Rows After Deploy (`v1.1.0`)

Compares post-deploy rows (live D1 or a JSON file via `--after`) against a tracked invariant snapshot. Flags `MISSING_TABLE`, `MISSING_ROW_KEY`, and `COLUMN_CHANGED`, while allowing newly added rows.

```bash
# Live check against D1
node bin/d1-guard.mjs check-invariants --before .d1-guard-invariants.json --remote

# Offline synthetic check (included in examples/)
node bin/d1-guard.mjs check-invariants \
  --before examples/invariants-before.json \
  --after examples/invariants-after-substitution.json \
  --json
```

### 6. `smoke` — Post-Deploy HTTP Status Check

```bash
node bin/d1-guard.mjs smoke \
  --urls https://example.com,https://example.com/health \
  --status 200 \
  --timeout 8000
```

---

## Known Limitations & Complementing Checks

This tool is a **first-pass guardrail**, not a proof of full data integrity or uptime:

- **Row-count `verify` allows equal-count substitutions:** If a table contains **`[A, B]`** before deploy and **`[A, C]`** after deploy, both counts equal `2`, so `verify` returns `passed: true`. Use **`snapshot-invariants` / `check-invariants`** for critical known row keys and columns.
- **Invariant checks are scoped to configured keys/columns:** `check-invariants` verifies **only** the explicit row keys and columns listed in the snapshot. It does **not** check untracked rows, full table contents, or uptime.
- **Regex/pattern-based SQL scanning:** `scan-sql` checks the selected rules listed below and is not a full SQLite parser or query planner.
- **Point-in-time HTTP smoke check:** `smoke` checks single-request HTTP status codes at execution time and does not measure ongoing uptime or payload correctness.

- **Recommended companion checks for critical tables:**
  - Review `EXPLAIN QUERY PLAN` for changed queries before shipping.
  - Maintain verified backups outside the live database before running destructive maintenance.

---

## SQL Safety Rules

| Rule ID | Default Severity | What It Catches | Safe Additive Alternative |
| :--- | :---: | :--- | :--- |
| `NO_DROP_TABLE` | Error | `DROP TABLE ...` | Keep table during deploy; retire after full backup & verification |
| `NO_DROP_COLUMN` | Error | `ALTER TABLE ... DROP COLUMN` | Use expand-and-contract (stop reading/writing first) |
| `NO_TRUNCATE` | Error | `TRUNCATE ...` | Targeted `DELETE` with explicit `WHERE` clause |
| `NO_UNBOUNDED_DELETE` | Error | `DELETE FROM ...` without `WHERE` | Selective `WHERE` clause or soft-delete flag |
| `NO_INSERT_OR_REPLACE` | Error | `INSERT OR REPLACE` / `REPLACE INTO` | `INSERT INTO ... ON CONFLICT(...) DO UPDATE SET ...` |
| `NO_DESTRUCTIVE_PRAGMA` | Error | `foreign_keys = OFF`, `writable_schema = ON` | Keep SQLite integrity constraints enabled |
| `ADD_COLUMN_NOT_NULL_NO_DEFAULT` | Warning *(Error with `--strict`)* | `ADD COLUMN ... NOT NULL` without `DEFAULT` | Add a safe `DEFAULT` or add nullable column then backfill |

---

## GitHub Actions Example

```yaml
name: D1 Safety Gate

on: [pull_request]

jobs:
  guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Clone d1-zero-downtime-guard
        run: git clone --depth 1 https://github.com/nuttawut-suratin/d1-zero-downtime-guard.git /tmp/d1-guard
      - name: Scan SQL migrations
        run: node /tmp/d1-guard/bin/d1-guard.mjs scan-sql ./migrations --strict
```

---

## Exit Codes

| Code | Meaning |
| :---: | :--- |
| `0` | All configured checks passed |
| `1` | Rule violation, net row-count decrease, missing table, invariant violation, or smoke-check failure |
| `2` | Invalid CLI usage or missing input file |

---

## Design Principles

- **Zero runtime dependencies** — small, readable, auditable ESM code using built-in Node.js modules only.
- **No hidden network calls** — only `smoke` and `wrangler` commands touch the network, strictly when you invoke them.
- **Clean-room standalone utility** — intentionally decoupled from any private application code or business logic.

---

## Development

```bash
npm test
```

## License

[MIT](./LICENSE) — Copyright (c) 2026 [Nuttawut Suratin](https://github.com/nuttawut-suratin) · [nuttawut.com](https://nuttawut.com)
