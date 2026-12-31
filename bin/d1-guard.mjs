#!/usr/bin/env node
import fs from "node:fs";
import { scanSqlPath } from "../src/sql-scanner.mjs";
import { createSnapshotObject, compareSnapshots, validateTableName } from "../src/row-guard.mjs";
import {
  validateIdentifier,
  createInvariantSnapshot,
  compareInvariants,
} from "../src/invariant-guard.mjs";
import { fetchD1RowCounts, fetchD1TrackedRows } from "../src/wrangler-runner.mjs";
import { runSmokeChecks } from "../src/smoke-check.mjs";

const VERSION = "1.1.0";

function printHelp() {
  console.log(`d1-zero-downtime-guard v${VERSION}
Zero-dependency safety gate for Cloudflare D1 migrations & deploys.

Usage:
  d1-guard scan-sql <file-or-dir> [--allow-replace=t1,t2] [--strict] [--json]
  d1-guard snapshot --db <name> --tables t1,t2 [--remote|--local] [--out <file>]
  d1-guard verify --snapshot <file> [--db <name> --remote|--local | --after-file <file>] [--json]
  d1-guard snapshot-invariants --db <name> --table <t> --key-col <col> --keys <k1,k2> --cols <c1,c2> [--hash] [--remote|--local] [--out <file>]
  d1-guard check-invariants --before <file> [--after <file> | --db <name> --remote|--local] [--json]
  d1-guard smoke --urls <u1,u2> [--timeout <ms>] [--status <code>] [--json]
  d1-guard --help | --version

Exit codes:
  0  All checks passed
  1  Safety violation or verification failure
  2  Invalid CLI usage`);
}

function parseFlags(tokens) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const eqIndex = token.indexOf("=");
    if (eqIndex !== -1) {
      const key = token.slice(2, eqIndex);
      flags[key] = token.slice(eqIndex + 1);
      continue;
    }
    const key = token.slice(2);
    const next = tokens[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }

  return { positionals, flags };
}

function parseCsv(value) {
  if (!value || value === true) return [];
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function printUsageError(message) {
  console.error(`Error: ${message}\nRun "d1-guard --help" for usage.`);
  process.exit(2);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    printHelp();
    process.exit(0);
  }
  if (args.includes("--version") || args.includes("-v")) {
    console.log(VERSION);
    process.exit(0);
  }

  const command = args[0];
  const { positionals, flags } = parseFlags(args.slice(1));
  const asJson = Boolean(flags.json);

  if (command === "scan-sql") {
    const target = positionals[0];
    if (!target) printUsageError("Missing <file-or-dir> for scan-sql.");
    if (!fs.existsSync(target)) printUsageError(`Path not found: ${target}`);

    const allowReplaceTables = parseCsv(flags["allow-replace"]);
    const strict = Boolean(flags.strict);
    const result = scanSqlPath(target, { allowReplaceTables, strict });

    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      if (result.findings.length === 0) {
        console.log(`PASS: Scanned ${result.filesScanned} SQL file(s) — 0 errors, 0 warnings.`);
      } else {
        for (const f of result.findings) {
          const level = f.severity.toUpperCase();
          console.log(`[${level}] ${f.file}:${f.line} (${f.rule})`);
          console.log(`  Reason: ${f.message}`);
          console.log(`  Fix:    ${f.recommendation}`);
        }
        console.log(
          `\n${result.passed ? "PASS" : "FAIL"}: Scanned ${result.filesScanned} SQL file(s) — ${result.errors} error(s), ${result.warnings} warning(s).`
        );
      }
    }

    process.exit(result.passed ? 0 : 1);
  }

  if (command === "snapshot") {
    const db = typeof flags.db === "string" ? flags.db : "";
    const tables = parseCsv(flags.tables);
    const remote = Boolean(flags.remote);
    const local = Boolean(flags.local);
    const outFile = typeof flags.out === "string" ? flags.out : ".d1-guard-snapshot.json";

    if (!db) printUsageError("Missing --db <name>.");
    if (tables.length === 0) printUsageError("Missing --tables <t1,t2,...>.");
    if (remote && local) printUsageError("Specify either --remote or --local, not both.");

    for (const table of tables) validateTableName(table);

    const counts = fetchD1RowCounts({ db, tables, remote, local });
    const snapshot = createSnapshotObject(db, counts);
    fs.writeFileSync(outFile, JSON.stringify(snapshot, null, 2) + "\n", "utf8");

    console.log(`Saved pre-deploy snapshot to ${outFile} (${tables.length} table(s)).`);
    for (const [table, count] of Object.entries(snapshot.tables)) {
      console.log(`  ${table}: ${count} rows`);
    }
    process.exit(0);
  }

  if (command === "verify") {
    const snapshotFile = typeof flags.snapshot === "string" ? flags.snapshot : "";
    if (!snapshotFile) printUsageError("Missing --snapshot <file>.");
    if (!fs.existsSync(snapshotFile)) printUsageError(`Snapshot file not found: ${snapshotFile}`);

    const beforeSnapshot = JSON.parse(fs.readFileSync(snapshotFile, "utf8"));
    const trackedTables = Object.keys(beforeSnapshot.tables ?? {});
    if (trackedTables.length === 0) printUsageError("Snapshot contains no tracked tables.");

    let afterCounts;
    if (typeof flags["after-file"] === "string") {
      if (!fs.existsSync(flags["after-file"])) {
        printUsageError(`After-counts file not found: ${flags["after-file"]}`);
      }
      const parsedAfter = JSON.parse(fs.readFileSync(flags["after-file"], "utf8"));
      afterCounts = parsedAfter.tables ?? parsedAfter;
    } else {
      const db = typeof flags.db === "string" ? flags.db : beforeSnapshot.database;
      const remote = Boolean(flags.remote);
      const local = Boolean(flags.local);
      if (!db) printUsageError("Missing --db <name> (or provide --after-file <file>).");
      if (remote && local) printUsageError("Specify either --remote or --local, not both.");
      afterCounts = fetchD1RowCounts({ db, tables: trackedTables, remote, local });
    }

    const result = compareSnapshots(beforeSnapshot, afterCounts);

    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const row of result.checked) {
        const deltaText = row.delta === null ? "n/a" : row.delta >= 0 ? `+${row.delta}` : String(row.delta);
        const tag = row.ok ? "OK" : "REGRESSION";
        console.log(`[${tag}] ${row.table}: ${row.before} -> ${row.after ?? "missing"} (${deltaText})`);
      }
      console.log(
        `\n${result.passed ? "PASS" : "FAIL"}: ${result.checked.length} table(s) verified, ${result.regressions.length} regression(s).`
      );
    }

    process.exit(result.passed ? 0 : 1);
  }

  if (command === "snapshot-invariants") {
    const db = typeof flags.db === "string" ? flags.db : "";
    const table = typeof flags.table === "string" ? flags.table : "";
    const keyCol = typeof flags["key-col"] === "string" ? flags["key-col"] : "";
    const keys = parseCsv(flags.keys);
    const cols = parseCsv(flags.cols);
    const hashValues = Boolean(flags.hash);
    const remote = Boolean(flags.remote);
    const local = Boolean(flags.local);
    const outFile = typeof flags.out === "string" ? flags.out : ".d1-guard-invariants.json";

    if (!db) printUsageError("Missing --db <name>.");
    if (!table) printUsageError("Missing --table <name>.");
    if (!keyCol) printUsageError("Missing --key-col <col>.");
    if (keys.length === 0) printUsageError("Missing --keys <k1,k2,...>.");
    if (cols.length === 0) printUsageError("Missing --cols <c1,c2,...>.");
    if (remote && local) printUsageError("Specify either --remote or --local, not both.");

    validateIdentifier(table, "table name");
    validateIdentifier(keyCol, "key column");
    for (const col of cols) validateIdentifier(col, "column name");

    const rowsByKey = fetchD1TrackedRows({ db, table, keyCol, keys, cols, remote, local });
    const snapshot = createInvariantSnapshot({
      database: db,
      table,
      keyCol,
      cols,
      rowsByKey,
      hashValues,
    });
    fs.writeFileSync(outFile, JSON.stringify(snapshot, null, 2) + "\n", "utf8");

    const capturedCount = Object.keys(snapshot.tables[table].rows).length;
    console.log(
      `Saved invariant snapshot to ${outFile} (${table}: ${capturedCount}/${keys.length} tracked key(s), hash=${hashValues}).`
    );
    process.exit(0);
  }

  if (command === "check-invariants") {
    const beforeFile = typeof flags.before === "string" ? flags.before : "";
    if (!beforeFile) printUsageError("Missing --before <file>.");
    if (!fs.existsSync(beforeFile)) printUsageError(`Before snapshot file not found: ${beforeFile}`);

    const beforeSnapshot = JSON.parse(fs.readFileSync(beforeFile, "utf8"));
    const trackedTables = Object.keys(beforeSnapshot.tables ?? {});
    if (trackedTables.length === 0) printUsageError("Invariant snapshot contains no tracked tables.");

    let afterTablesMap;
    if (typeof flags.after === "string") {
      if (!fs.existsSync(flags.after)) printUsageError(`After snapshot file not found: ${flags.after}`);
      const parsedAfter = JSON.parse(fs.readFileSync(flags.after, "utf8"));
      afterTablesMap = parsedAfter.tables ?? parsedAfter;
    } else {
      const db = typeof flags.db === "string" ? flags.db : beforeSnapshot.database;
      const remote = Boolean(flags.remote);
      const local = Boolean(flags.local);
      if (!db) printUsageError("Missing --db <name> (or provide --after <file>).");
      if (remote && local) printUsageError("Specify either --remote or --local, not both.");

      afterTablesMap = {};
      for (const table of trackedTables) {
        const spec = beforeSnapshot.tables[table] ?? {};
        const keys = Object.keys(spec.rows ?? {});
        if (keys.length === 0) {
          afterTablesMap[table] = {};
          continue;
        }
        afterTablesMap[table] = fetchD1TrackedRows({
          db,
          table,
          keyCol: spec.keyCol,
          keys,
          cols: spec.cols,
          remote,
          local,
        });
      }
    }

    const result = compareInvariants(beforeSnapshot, afterTablesMap);

    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const v of result.violations) {
        if (v.type === "MISSING_TABLE") {
          console.log(`[MISSING_TABLE] ${v.table} — table absent in post-deploy data`);
        } else if (v.type === "MISSING_ROW_KEY") {
          console.log(`[MISSING_ROW_KEY] ${v.table} key="${v.key}" — tracked row missing`);
        } else {
          console.log(
            `[COLUMN_CHANGED] ${v.table} key="${v.key}" col="${v.column}": ${JSON.stringify(v.expected)} -> ${JSON.stringify(v.actual)}`
          );
        }
      }
      console.log(
        `${result.violations.length > 0 ? "\n" : ""}${result.passed ? "PASS" : "FAIL"}: ${result.checkedTables} table(s), ${result.checkedRows} tracked row(s) checked, ${result.violations.length} violation(s).`
      );
    }

    process.exit(result.passed ? 0 : 1);
  }

  if (command === "smoke") {
    const urls = parseCsv(flags.urls);
    if (urls.length === 0) printUsageError("Missing --urls <u1,u2,...>.");

    const timeoutMs = flags.timeout ? Number(flags.timeout) : 8000;
    const expectedStatus = flags.status ? Number(flags.status) : 200;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) printUsageError("Invalid --timeout value.");
    if (!Number.isInteger(expectedStatus) || expectedStatus < 100 || expectedStatus > 599) {
      printUsageError("Invalid --status value.");
    }

    const result = await runSmokeChecks(urls, { timeoutMs, expectedStatus });

    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const item of result.results) {
        const tag = item.ok ? "OK" : "FAIL";
        const statusText = item.status === null ? "ERR" : `HTTP ${item.status}`;
        console.log(`[${tag}] ${item.url} -> ${statusText} (${item.latencyMs}ms)${item.error ? ` — ${item.error}` : ""}`);
      }
      console.log(`\n${result.passed ? "PASS" : "FAIL"}: ${result.results.length} endpoint(s) checked.`);
    }

    process.exit(result.passed ? 0 : 1);
  }

  printUsageError(`Unknown command "${command}".`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
