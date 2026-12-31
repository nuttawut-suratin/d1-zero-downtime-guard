import { execFileSync } from "node:child_process";
import { validateTableName } from "./row-guard.mjs";
import { validateIdentifier } from "./invariant-guard.mjs";

function parseWranglerRowsJson(stdout, table) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw new Error(`Failed to parse wrangler JSON output for table "${table}": ${err.message}`);
  }

  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  const rows = first?.results;
  if (!Array.isArray(rows)) {
    throw new Error(`Unexpected wrangler output for table "${table}": missing results array.`);
  }
  return rows;
}

function parseWranglerCountJson(stdout, table) {
  const rows = parseWranglerRowsJson(stdout, table);
  if (rows.length === 0) {
    throw new Error(`Unexpected wrangler output for table "${table}": empty results array.`);
  }

  const value = Number(rows[0].row_count);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid row_count returned for table "${table}": ${rows[0].row_count}`);
  }
  return value;
}

function escapeSqlStringLiteral(rawKey) {
  const key = String(rawKey ?? "");
  if (key.length === 0) {
    throw new Error("Tracked row keys must not be empty.");
  }
  if (/[\0\r\n]/.test(key)) {
    throw new Error("Tracked row keys must not contain NUL or newline characters.");
  }
  return `'${key.replaceAll("'", "''")}'`;
}

/**
 * Fetches exact COUNT(*) values for validated tables via Wrangler CLI using
 * safe array arguments (no shell interpolation).
 */
export function fetchD1RowCounts({
  db,
  tables,
  remote = false,
  local = false,
  wranglerBin = "wrangler",
}) {
  if (!db || typeof db !== "string") {
    throw new Error("Database name (--db) is required.");
  }
  if (!Array.isArray(tables) || tables.length === 0) {
    throw new Error("At least one table name is required.");
  }
  if (remote && local) {
    throw new Error("Choose either --remote or --local, not both.");
  }

  const counts = {};
  for (const rawTable of tables) {
    const table = validateTableName(rawTable);
    const sql = `SELECT COUNT(*) AS row_count FROM "${table}";`;
    const args = ["d1", "execute", db, "--command", sql, "--json"];
    if (remote) args.push("--remote");
    if (local) args.push("--local");

    const stdout = execFileSync(wranglerBin, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    counts[table] = parseWranglerCountJson(stdout, table);
  }
  return counts;
}

/**
 * Fetches selected columns for explicit tracked row keys via Wrangler CLI
 * using validated identifiers, escaped literals, and safe array arguments.
 */
export function fetchD1TrackedRows({
  db,
  table: rawTable,
  keyCol: rawKeyCol,
  keys,
  cols: rawCols,
  remote = false,
  local = false,
  wranglerBin = "wrangler",
}) {
  if (!db || typeof db !== "string") {
    throw new Error("Database name (--db) is required.");
  }
  if (remote && local) {
    throw new Error("Choose either --remote or --local, not both.");
  }

  const table = validateIdentifier(rawTable, "table name");
  const keyCol = validateIdentifier(rawKeyCol, "key column");

  if (!Array.isArray(keys) || keys.length === 0) {
    throw new Error("At least one tracked row key is required.");
  }
  if (!Array.isArray(rawCols) || rawCols.length === 0) {
    throw new Error("At least one column name is required.");
  }

  const validCols = [...new Set(rawCols.map((c) => validateIdentifier(c, "column name")))];
  const selectCols = [...new Set([keyCol, ...validCols])];
  const quotedCols = selectCols.map((c) => `"${c}"`).join(", ");
  const escapedKeys = keys.map((k) => escapeSqlStringLiteral(k)).join(", ");

  const sql = `SELECT ${quotedCols} FROM "${table}" WHERE "${keyCol}" IN (${escapedKeys});`;
  const args = ["d1", "execute", db, "--command", sql, "--json"];
  if (remote) args.push("--remote");
  if (local) args.push("--local");

  const stdout = execFileSync(wranglerBin, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  const rows = parseWranglerRowsJson(stdout, table);
  const rowsByKey = {};
  for (const row of rows) {
    if (row && Object.prototype.hasOwnProperty.call(row, keyCol)) {
      const key = String(row[keyCol]);
      const entry = {};
      for (const col of validCols) {
        entry[col] = row[col] ?? null;
      }
      rowsByKey[key] = entry;
    }
  }
  return rowsByKey;
}
