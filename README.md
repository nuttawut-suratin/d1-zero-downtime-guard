# d1-zero-downtime-guard

**Zero-dependency CLI for Cloudflare D1 migrations.**

**Flags selected risky SQL patterns and detects net row-count decreases or missing tracked tables. It does not verify row identity, contents, or uptime.**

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

### 4. `smoke` — Post-Deploy HTTP Status Check

```bash
node bin/d1-guard.mjs smoke \
  --urls https://example.com,https://example.com/health \
  --status 200 \
  --timeout 8000
```

---

## Known Limitations & Complementing Checks

This tool is a **first-pass guardrail**, not a proof of full data integrity or uptime:

- **Row replacements with equal counts pass:** If a table contains rows **`[A, B]`** before deploy and **`[A, C]`** after deploy, both counts equal `2`. `verify` returns `passed: true` because it only checks net row counts — it does **not** verify row identity or column contents.
- **Regex/pattern-based SQL scanning:** `scan-sql` checks the selected rules listed below and is not a full SQLite parser or query planner.
- **Point-in-time HTTP smoke check:** `smoke` checks single-request HTTP status codes at execution time and does not measure ongoing uptime or payload correctness.

**Recommended companion checks for critical tables:**
- Add synthetic key-presence or invariant assertions (e.g., verify critical IDs and required column values remain intact after a migration).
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
| `1` | Rule violation, net row-count decrease, missing table, or smoke-check failure |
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
