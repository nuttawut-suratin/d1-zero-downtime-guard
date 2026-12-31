import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { scanSqlContent } from "../src/sql-scanner.mjs";
import { validateTableName, createSnapshotObject, compareSnapshots } from "../src/row-guard.mjs";
import {
  validateIdentifier,
  hashFieldValue,
  createInvariantSnapshot,
  compareInvariants,
} from "../src/invariant-guard.mjs";
import { runSmokeChecks } from "../src/smoke-check.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BIN = path.join(ROOT, "bin", "d1-guard.mjs");

describe("sql-scanner", () => {
  it("passes safe additive migration with zero errors and warnings", () => {
    const sql = fs.readFileSync(path.join(ROOT, "examples", "safe-migration.sql"), "utf8");
    const result = scanSqlContent(sql, "safe-migration.sql");
    assert.equal(result.passed, true);
    assert.equal(result.errors, 0);
    assert.equal(result.warnings, 0);
  });

  it("detects destructive SQL rules with accurate line numbers", () => {
    const sql = fs.readFileSync(path.join(ROOT, "examples", "dangerous-migration.sql"), "utf8");
    const result = scanSqlContent(sql, "dangerous-migration.sql");
    assert.equal(result.passed, false);

    const byRule = Object.fromEntries(result.findings.map((f) => [f.rule, f]));
    assert.equal(byRule.NO_DROP_TABLE.line, 3);
    assert.equal(byRule.NO_DROP_COLUMN.line, 5);
    assert.equal(byRule.NO_INSERT_OR_REPLACE.line, 7);
    assert.equal(byRule.NO_UNBOUNDED_DELETE.line, 10);
    assert.equal(byRule.ADD_COLUMN_NOT_NULL_NO_DEFAULT.line, 12);
    assert.equal(byRule.ADD_COLUMN_NOT_NULL_NO_DEFAULT.severity, "warning");
  });

  it("does not trigger false positives inside comments or string literals", () => {
    const sql = `
      -- DROP TABLE users;
      /* TRUNCATE users; DELETE FROM users; */
      INSERT INTO notes (body) VALUES ('DROP TABLE users; INSERT OR REPLACE INTO x VALUES (1);');
    `;
    const result = scanSqlContent(sql, "comments.sql");
    assert.equal(result.passed, true);
    assert.equal(result.findings.length, 0);
  });

  it("supports allowReplaceTables and inline ignore directives", () => {
    const sql = `
      INSERT OR REPLACE INTO cache_entries (key, val) VALUES ('a', '1');
      INSERT OR REPLACE INTO ephemeral_tokens (id) VALUES ('t1'); -- d1-guard-ignore: NO_INSERT_OR_REPLACE
    `;
    const result = scanSqlContent(sql, "allow.sql", {
      allowReplaceTables: ["cache_entries"],
    });
    assert.equal(result.passed, true);
    assert.equal(result.errors, 0);
  });

  it("promotes ADD_COLUMN_NOT_NULL_NO_DEFAULT to error in strict mode", () => {
    const sql = `ALTER TABLE users ADD COLUMN role TEXT NOT NULL;`;
    const normal = scanSqlContent(sql, "normal.sql", { strict: false });
    const strict = scanSqlContent(sql, "strict.sql", { strict: true });
    assert.equal(normal.passed, true);
    assert.equal(normal.warnings, 1);
    assert.equal(strict.passed, false);
    assert.equal(strict.errors, 1);
  });

  it("detects TRUNCATE and destructive PRAGMAs", () => {
    const sql = `
      PRAGMA foreign_keys = OFF;
      PRAGMA writable_schema = ON;
      TRUNCATE TABLE sessions;
    `;
    const result = scanSqlContent(sql, "pragmas.sql");
    assert.equal(result.passed, false);
    assert.equal(result.errors, 3);
  });
});

describe("row-guard", () => {
  it("rejects invalid table names and SQL injection attempts", () => {
    assert.equal(validateTableName("users_v2"), "users_v2");
    assert.throws(() => validateTableName("users; DROP TABLE x"));
    assert.throws(() => validateTableName("123invalid"));
    assert.throws(() => validateTableName("schema.table"));
  });

  it("passes when row counts stay equal or increase", () => {
    const before = createSnapshotObject("app-db", { users: 100, orders: 50 }, "2026-12-29T00:00:00Z");
    const result = compareSnapshots(before, { users: 105, orders: 50 });
    assert.equal(result.passed, true);
    assert.equal(result.regressions.length, 0);
  });

  it("fails when any table loses rows or is missing", () => {
    const before = createSnapshotObject("app-db", { users: 100, orders: 50 }, "2026-12-29T00:00:00Z");
    const result = compareSnapshots(before, { users: 99 });
    assert.equal(result.passed, false);
    assert.equal(result.regressions.length, 2);
    assert.equal(result.regressions[0].reason, "ROW_COUNT_DECREASED");
    assert.equal(result.regressions[1].reason, "MISSING_AFTER_COUNT");
  });
});

describe("smoke-check", () => {
  let server;
  let baseUrl;

  after(() => {
    if (server) server.close();
  });

  it("passes on HTTP 200 and fails on HTTP 500", async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/ok") {
        res.writeHead(200);
        res.end("ok");
      } else {
        res.writeHead(500);
        res.end("boom");
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;

    const passRes = await runSmokeChecks([`${baseUrl}/ok`]);
    assert.equal(passRes.passed, true);
    assert.equal(passRes.results[0].status, 200);

    const failRes = await runSmokeChecks([`${baseUrl}/ok`, `${baseUrl}/fail`]);
    assert.equal(failRes.passed, false);
    assert.equal(failRes.results[1].status, 500);
  });
});

describe("cli end-to-end", () => {
  it("returns exit 0 for safe SQL and exit 1 for dangerous SQL", () => {
    const safe = spawnSync(process.execPath, [BIN, "scan-sql", "examples/safe-migration.sql"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(safe.status, 0);

    const danger = spawnSync(process.execPath, [BIN, "scan-sql", "examples/dangerous-migration.sql"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(danger.status, 1);
    assert.match(danger.stdout, /NO_DROP_TABLE/);
    assert.match(danger.stdout, /NO_INSERT_OR_REPLACE/);
  });

  it("verifies snapshots via --after-file cleanly", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "d1-guard-test-"));
    try {
      const beforePath = path.join(tmpDir, "before.json");
      const afterOkPath = path.join(tmpDir, "after-ok.json");
      const afterBadPath = path.join(tmpDir, "after-bad.json");

      fs.writeFileSync(beforePath, JSON.stringify({ database: "demo", tables: { users: 10, items: 20 } }));
      fs.writeFileSync(afterOkPath, JSON.stringify({ users: 10, items: 25 }));
      fs.writeFileSync(afterBadPath, JSON.stringify({ users: 8, items: 25 }));

      const okRun = spawnSync(
        process.execPath,
        [BIN, "verify", "--snapshot", beforePath, "--after-file", afterOkPath],
        { cwd: ROOT, encoding: "utf8" }
      );
      assert.equal(okRun.status, 0);

      const badRun = spawnSync(
        process.execPath,
        [BIN, "verify", "--snapshot", beforePath, "--after-file", afterBadPath],
        { cwd: ROOT, encoding: "utf8" }
      );
      assert.equal(badRun.status, 1);
      assert.match(badRun.stdout, /REGRESSION/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("invariant-guard", () => {
  it("detects [A, B] -> [A, C] row substitution while compareSnapshots passes", () => {
    const countBefore = createSnapshotObject("demo-app-db", { user_profiles: 2 }, "2026-12-31T00:00:00Z");
    const countResult = compareSnapshots(countBefore, { user_profiles: 2 });
    assert.equal(countResult.passed, true);

    const before = createInvariantSnapshot({
      database: "demo-app-db",
      table: "user_profiles",
      keyCol: "user_id",
      cols: ["plan_tier", "status"],
      rowsByKey: {
        "u-demo-1": { plan_tier: "pro", status: "active" },
        "u-demo-2": { plan_tier: "pro", status: "active" },
      },
      capturedAt: "2026-12-31T00:00:00Z",
    });

    const after = {
      user_profiles: {
        "u-demo-1": { plan_tier: "pro", status: "active" },
        "u-demo-3": { plan_tier: "pro", status: "active" },
      },
    };

    const result = compareInvariants(before, after);
    assert.equal(result.passed, false);
    assert.equal(result.checkedTables, 1);
    assert.equal(result.checkedRows, 2);
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0].type, "MISSING_ROW_KEY");
    assert.equal(result.violations[0].key, "u-demo-2");
  });

  it("detects silent column reset (COLUMN_CHANGED)", () => {
    const before = createInvariantSnapshot({
      database: "demo-app-db",
      table: "user_profiles",
      keyCol: "user_id",
      cols: ["plan_tier", "status"],
      rowsByKey: {
        "u-demo-1": { plan_tier: "pro", status: "active" },
      },
    });

    const result = compareInvariants(before, {
      user_profiles: {
        "u-demo-1": { plan_tier: "free", status: "active" },
      },
    });

    assert.equal(result.passed, false);
    assert.equal(result.violations.length, 1);
    assert.deepEqual(result.violations[0], {
      type: "COLUMN_CHANGED",
      table: "user_profiles",
      key: "u-demo-1",
      column: "plan_tier",
      expected: "pro",
      actual: "free",
    });
  });

  it("passes when tracked rows match and extra new rows are added", () => {
    const before = createInvariantSnapshot({
      database: "demo-app-db",
      table: "user_profiles",
      keyCol: "user_id",
      cols: ["plan_tier", "status"],
      rowsByKey: {
        "u-demo-1": { plan_tier: "pro", status: "active" },
      },
    });

    const result = compareInvariants(before, {
      user_profiles: {
        "u-demo-1": { plan_tier: "pro", status: "active" },
        "u-demo-9": { plan_tier: "free", status: "active" },
      },
    });

    assert.equal(result.passed, true);
    assert.equal(result.violations.length, 0);
  });

  it("supports hashValues mode without double-hashing sha256 values", () => {
    const expectedHash = hashFieldValue("pro");
    const before = createInvariantSnapshot({
      database: "demo-app-db",
      table: "user_profiles",
      keyCol: "user_id",
      cols: ["plan_tier"],
      rowsByKey: {
        "u-demo-1": { plan_tier: "pro" },
      },
      hashValues: true,
    });

    assert.equal(before.tables.user_profiles.rows["u-demo-1"].plan_tier, expectedHash);

    const passRaw = compareInvariants(before, {
      user_profiles: { "u-demo-1": { plan_tier: "pro" } },
    });
    assert.equal(passRaw.passed, true);

    const passPrehashed = compareInvariants(before, {
      user_profiles: { "u-demo-1": { plan_tier: expectedHash } },
    });
    assert.equal(passPrehashed.passed, true);

    const failChanged = compareInvariants(before, {
      user_profiles: { "u-demo-1": { plan_tier: "free" } },
    });
    assert.equal(failChanged.passed, false);
    assert.equal(failChanged.violations[0].type, "COLUMN_CHANGED");
    assert.equal(failChanged.violations[0].expected, expectedHash);
    assert.equal(failChanged.violations[0].actual, hashFieldValue("free"));
  });

  it("detects MISSING_TABLE when tracked table is absent", () => {
    const before = createInvariantSnapshot({
      database: "demo-app-db",
      table: "user_profiles",
      keyCol: "user_id",
      cols: ["plan_tier"],
      rowsByKey: { "u-demo-1": { plan_tier: "pro" } },
    });

    const result = compareInvariants(before, {});
    assert.equal(result.passed, false);
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0].type, "MISSING_TABLE");
    assert.equal(result.violations[0].table, "user_profiles");
  });

  it("rejects invalid SQL identifiers and injection attempts", () => {
    assert.equal(validateIdentifier("plan_tier", "column name"), "plan_tier");
    assert.throws(() => validateIdentifier("plan_tier; DROP TABLE users", "column name"));
    assert.throws(() => validateIdentifier("1bad", "table name"));
    assert.throws(() =>
      createInvariantSnapshot({
        table: "user_profiles",
        keyCol: "id; --",
        cols: ["status"],
        rowsByKey: {},
      })
    );
    assert.throws(() =>
      createInvariantSnapshot({
        table: "user_profiles",
        keyCol: "user_id",
        cols: ["status FROM sqlite_master"],
        rowsByKey: {},
      })
    );
  });

  it("cli check-invariants returns exit 0 on pass, exit 1 on substitution, and exit 2 on missing --before", () => {
    const passRun = spawnSync(
      process.execPath,
      [
        BIN,
        "check-invariants",
        "--before",
        "examples/invariants-before.json",
        "--after",
        "examples/invariants-before.json",
      ],
      { cwd: ROOT, encoding: "utf8" }
    );
    assert.equal(passRun.status, 0);
    assert.match(passRun.stdout, /PASS:/);

    const failRun = spawnSync(
      process.execPath,
      [
        BIN,
        "check-invariants",
        "--before",
        "examples/invariants-before.json",
        "--after",
        "examples/invariants-after-substitution.json",
      ],
      { cwd: ROOT, encoding: "utf8" }
    );
    assert.equal(failRun.status, 1);
    assert.match(failRun.stdout, /MISSING_ROW_KEY/);
    assert.match(failRun.stdout, /COLUMN_CHANGED/);

    const usageRun = spawnSync(process.execPath, [BIN, "check-invariants"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(usageRun.status, 2);
  });
});
