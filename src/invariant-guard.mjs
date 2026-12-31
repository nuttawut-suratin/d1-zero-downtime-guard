import crypto from "node:crypto";

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SHA256_PREFIX = "sha256:";

/**
 * Validates SQLite/D1 identifiers strictly to prevent SQL injection.
 */
export function validateIdentifier(name, kind = "identifier") {
  const trimmed = String(name ?? "").trim();
  if (!IDENTIFIER_RE.test(trimmed)) {
    throw new Error(
      `Invalid ${kind} "${trimmed}". Allowed pattern: ^[A-Za-z_][A-Za-z0-9_]*$`
    );
  }
  return trimmed;
}

/**
 * Hashes a field value deterministically as sha256:<hex> so snapshots can
 * avoid storing plaintext column values.
 */
export function hashFieldValue(value) {
  const payload = JSON.stringify(value ?? null);
  const digest = crypto.createHash("sha256").update(payload, "utf8").digest("hex");
  return `${SHA256_PREFIX}${digest}`;
}

function normalizeValue(value, hashValues) {
  const normalized = value ?? null;
  if (!hashValues) return normalized;
  if (typeof normalized === "string" && normalized.startsWith(SHA256_PREFIX)) {
    return normalized;
  }
  return hashFieldValue(normalized);
}

/**
 * Builds a deterministic invariant snapshot for tracked row keys and columns.
 */
export function createInvariantSnapshot({
  database = "",
  table,
  keyCol,
  cols = [],
  rowsByKey = {},
  hashValues = false,
  capturedAt = new Date().toISOString(),
}) {
  const validTable = validateIdentifier(table, "table name");
  const validKeyCol = validateIdentifier(keyCol, "key column");

  if (!Array.isArray(cols) || cols.length === 0) {
    throw new Error("At least one column name is required for invariant snapshots.");
  }
  const validCols = cols.map((c) => validateIdentifier(c, "column name"));
  const uniqueCols = [...new Set(validCols)];

  const rows = {};
  for (const [rawKey, row] of Object.entries(rowsByKey ?? {})) {
    const key = String(rawKey);
    const entry = {};
    for (const col of uniqueCols) {
      entry[col] = hashValues ? hashFieldValue(row?.[col] ?? null) : (row?.[col] ?? null);
    }
    rows[key] = entry;
  }

  return {
    schemaVersion: 1,
    database: String(database ?? ""),
    capturedAt,
    hashValues: Boolean(hashValues),
    tables: {
      [validTable]: {
        keyCol: validKeyCol,
        cols: uniqueCols,
        rows,
      },
    },
  };
}

/**
 * Compares post-deploy row data against a tracked invariant snapshot.
 * Detects MISSING_TABLE, MISSING_ROW_KEY, and COLUMN_CHANGED while allowing
 * extra new rows to be added.
 */
export function compareInvariants(beforeSnapshot, afterTablesMap) {
  const beforeTables = beforeSnapshot?.tables ?? {};
  const hashValues = Boolean(beforeSnapshot?.hashValues);
  const violations = [];
  let checkedTables = 0;
  let checkedRows = 0;

  for (const [table, spec] of Object.entries(beforeTables)) {
    checkedTables += 1;
    const expectedRows = spec?.rows ?? {};
    const cols = Array.isArray(spec?.cols) ? spec.cols : [];
    const hasTable =
      afterTablesMap !== null &&
      typeof afterTablesMap === "object" &&
      Object.prototype.hasOwnProperty.call(afterTablesMap, table);

    const rawAfterTable = hasTable ? afterTablesMap[table] : null;
    const afterRows =
      rawAfterTable && typeof rawAfterTable === "object"
        ? rawAfterTable.rows && typeof rawAfterTable.rows === "object" && !Array.isArray(rawAfterTable.rows)
          ? rawAfterTable.rows
          : rawAfterTable
        : null;

    if (!hasTable || !afterRows || typeof afterRows !== "object") {
      violations.push({
        type: "MISSING_TABLE",
        table,
        key: null,
        column: null,
        expected: Object.keys(expectedRows),
        actual: null,
      });
      continue;
    }

    for (const [key, expectedRow] of Object.entries(expectedRows)) {
      checkedRows += 1;
      const hasRow = Object.prototype.hasOwnProperty.call(afterRows, key);
      const actualRow = hasRow ? afterRows[key] : null;

      if (!hasRow || !actualRow || typeof actualRow !== "object") {
        violations.push({
          type: "MISSING_ROW_KEY",
          table,
          key,
          column: null,
          expected: "present",
          actual: "missing",
        });
        continue;
      }

      for (const col of cols) {
        const expectedVal = normalizeValue(expectedRow?.[col], hashValues);
        const actualVal = normalizeValue(actualRow?.[col], hashValues);

        if (JSON.stringify(expectedVal) !== JSON.stringify(actualVal)) {
          violations.push({
            type: "COLUMN_CHANGED",
            table,
            key,
            column: col,
            expected: expectedVal,
            actual: actualVal,
          });
        }
      }
    }
  }

  return {
    passed: violations.length === 0,
    checkedTables,
    checkedRows,
    violations,
  };
}
