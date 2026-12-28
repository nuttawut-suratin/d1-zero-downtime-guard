import { execFileSync } from "node:child_process";
import { validateTableName } from "./row-guard.mjs";

function parseWranglerCountJson(stdout, table) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw new Error(`Failed to parse wrangler JSON output for table "${table}": ${err.message}`);
  }

  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  const rows = first?.results;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(`Unexpected wrangler output for table "${table}": missing results array.`);
  }

  const value = Number(rows[0].row_count);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid row_count returned for table "${table}": ${rows[0].row_count}`);
  }
  return value;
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
