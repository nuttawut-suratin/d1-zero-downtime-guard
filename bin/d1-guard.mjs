#!/usr/bin/env node
import fs from "node:fs";
import { scanSqlPath } from "../src/sql-scanner.mjs";
import { createSnapshotObject, compareSnapshots, validateTableName } from "../src/row-guard.mjs";
import { fetchD1RowCounts } from "../src/wrangler-runner.mjs";
import { runSmokeChecks } from "../src/smoke-check.mjs";

const VERSION = "1.0.0";

function printHelp() {
  console.log(`d1-zero-downtime-guard v${VERSION}
Zero-dependency safety gate for Cloudflare D1 migrations & deploys.

Usage:
  d1-guard scan-sql <file-or-dir> [--allow-replace=t1,t2] [--strict] [--json]
  d1-guard snapshot --db <name> --tables t1,t2 [--remote|--local] [--out <file>]
  d1-guard verify --snapshot <file> [--db <name> --remote|--local | --after-file <file>] [--json]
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
