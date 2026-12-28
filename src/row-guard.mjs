const TABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Validates SQLite/D1 table identifiers strictly to prevent SQL injection.
 */
export function validateTableName(name) {
  const trimmed = String(name ?? "").trim();
  if (!TABLE_NAME_RE.test(trimmed)) {
    throw new Error(
      `Invalid table name "${trimmed}". Allowed pattern: ^[A-Za-z_][A-Za-z0-9_]*$`
    );
  }
  return trimmed;
}

/**
 * Builds a deterministic JSON snapshot record for pre-deploy row counts.
 */
export function createSnapshotObject(database, countsMap, capturedAt = new Date().toISOString()) {
  const tables = {};
  for (const [rawTable, rawCount] of Object.entries(countsMap)) {
    const table = validateTableName(rawTable);
    const count = Number(rawCount);
    if (!Number.isInteger(count) || count < 0) {
      throw new Error(`Invalid row count for table "${table}": ${rawCount}`);
    }
    tables[table] = count;
  }
  return {
    schemaVersion: 1,
    database: String(database ?? ""),
    capturedAt,
    tables,
  };
}

/**
 * Compares post-deploy row counts against a pre-deploy snapshot.
 * Fails if any tracked table is missing or lost rows (after < before).
 */
export function compareSnapshots(beforeSnapshot, afterCounts) {
  const beforeTables = beforeSnapshot?.tables ?? {};
  const regressions = [];
  const checked = [];

  for (const [table, beforeCount] of Object.entries(beforeTables)) {
    const hasAfter = Object.prototype.hasOwnProperty.call(afterCounts ?? {}, table);
    const afterCount = hasAfter ? Number(afterCounts[table]) : null;

    if (!hasAfter || !Number.isInteger(afterCount) || afterCount < 0) {
      regressions.push({
        table,
        before: beforeCount,
        after: afterCount,
        delta: null,
        reason: "MISSING_AFTER_COUNT",
      });
      checked.push({ table, before: beforeCount, after: afterCount, delta: null, ok: false });
      continue;
    }

    const delta = afterCount - beforeCount;
    const ok = afterCount >= beforeCount;
    if (!ok) {
      regressions.push({
        table,
        before: beforeCount,
        after: afterCount,
        delta,
        reason: "ROW_COUNT_DECREASED",
      });
    }
    checked.push({ table, before: beforeCount, after: afterCount, delta, ok });
  }

  return {
    passed: regressions.length === 0,
    checked,
    regressions,
  };
}
