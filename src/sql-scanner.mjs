import fs from "node:fs";
import path from "node:path";

/**
 * Strips SQL line comments (-- ...), block comments (/* ... *\/), and
 * single/double-quoted string literal contents while preserving newlines so
 * reported line numbers always match the original SQL file.
 *
 * Also collects inline ignore directives of the form:
 *   -- d1-guard-ignore: RULE_ID[, RULE_ID_2]
 */
export function stripSqlCommentsAndStrings(sql) {
  const ignoreByLine = new Map();
  const out = [];
  let line = 1;
  let i = 0;

  const recordIgnore = (lineNo, commentText) => {
    const match = commentText.match(/d1-guard-ignore:\s*([A-Z0-9_,\s-]+)/i);
    if (!match) return;
    const set = ignoreByLine.get(lineNo) ?? new Set();
    for (const token of match[1].split(",")) {
      const rule = token.trim().toUpperCase();
      if (rule) set.add(rule);
    }
    ignoreByLine.set(lineNo, set);
  };

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Single-line comment
    if (ch === "-" && next === "-") {
      const commentLine = line;
      let j = i + 2;
      while (j < sql.length && sql[j] !== "\n") j++;
      recordIgnore(commentLine, sql.slice(i + 2, j));
      out.push(" ");
      i = j;
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      const commentStartLine = line;
      let j = i + 2;
      while (j < sql.length && !(sql[j] === "*" && sql[j + 1] === "/")) {
        if (sql[j] === "\n") {
          out.push("\n");
          line++;
        } else {
          out.push(" ");
        }
        j++;
      }
      recordIgnore(commentStartLine, sql.slice(i + 2, j));
      out.push(" ");
      i = Math.min(j + 2, sql.length);
      continue;
    }

    // Quoted string literal ('...' or "...") — keep quotes as empty markers so
    // identifier/syntax checks do not match words inside string payloads.
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(quote);
      i++;
      while (i < sql.length) {
        const cur = sql[i];
        if (cur === "\n") {
          out.push("\n");
          line++;
          i++;
          continue;
        }
        if (cur === quote) {
          if (sql[i + 1] === quote) {
            out.push(" ");
            i += 2;
            continue;
          }
          out.push(quote);
          i++;
          break;
        }
        out.push(" ");
        i++;
      }
      continue;
    }

    if (ch === "\n") line++;
    out.push(ch);
    i++;
  }

  return { cleaned: out.join(""), ignoreByLine };
}

function splitStatementsWithLines(cleanedSql) {
  const statements = [];
  let start = 0;
  let line = 1;
  let stmtStartLine = 1;
  let hasContent = false;

  for (let i = 0; i < cleanedSql.length; i++) {
    const ch = cleanedSql[i];
    if (!hasContent && !/\s/.test(ch) && ch !== ";") {
      hasContent = true;
      start = i;
      stmtStartLine = line;
    }
    if (ch === ";") {
      if (hasContent) {
        statements.push({
          text: cleanedSql.slice(start, i),
          startLine: stmtStartLine,
          endLine: line,
        });
      }
      start = i + 1;
      hasContent = false;
    }
    if (ch === "\n") line++;
  }

  if (hasContent) {
    statements.push({
      text: cleanedSql.slice(start),
      startLine: stmtStartLine,
      endLine: line,
    });
  }

  return statements;
}

function isIgnored(ignoreByLine, startLine, endLine, ruleId) {
  for (let l = startLine; l <= endLine; l++) {
    const set = ignoreByLine.get(l);
    if (set && (set.has(ruleId) || set.has("ALL"))) return true;
  }
  return false;
}

function lineOfIndex(text, startLine, index) {
  let offset = 0;
  for (let i = 0; i < index; i++) {
    if (text[i] === "\n") offset++;
  }
  return startLine + offset;
}

function normalizeTableToken(raw) {
  if (!raw) return "";
  return raw.replace(/[`"[\]]/g, "").split(".").pop().toLowerCase();
}

/**
 * Scans raw SQL text for destructive or risky migration statements.
 */
export function scanSqlContent(sql, filePath = "<input>", options = {}) {
  const strict = Boolean(options.strict);
  const allowReplaceTables = new Set(
    Array.from(options.allowReplaceTables ?? [], (t) => String(t).trim().toLowerCase()).filter(Boolean)
  );

  const { cleaned, ignoreByLine } = stripSqlCommentsAndStrings(sql);
  const statements = splitStatementsWithLines(cleaned);
  const findings = [];

  const pushFinding = (rule, severity, lineNo, message, recommendation) => {
    findings.push({
      file: filePath,
      line: lineNo,
      rule,
      severity,
      message,
      recommendation,
    });
  };

  for (const stmt of statements) {
    const raw = stmt.text;
    const compact = raw.replace(/\s+/g, " ").trim();
    if (!compact) continue;

    // 1. DROP TABLE
    const dropTableMatch = raw.match(/\bDROP\s+TABLE\b/i);
    if (dropTableMatch && !isIgnored(ignoreByLine, stmt.startLine, stmt.endLine, "NO_DROP_TABLE")) {
      pushFinding(
        "NO_DROP_TABLE",
        "error",
        lineOfIndex(raw, stmt.startLine, dropTableMatch.index),
        "DROP TABLE permanently destroys table data and breaks running code.",
        "Keep existing tables during deploy; add new tables alongside and retire unused ones only after full backup & verification."
      );
    }

    // 2. ALTER TABLE ... DROP COLUMN
    const dropColMatch = raw.match(/\bALTER\s+TABLE\b[\s\S]*?\bDROP\s+(?:COLUMN\s+)?/i);
    if (dropColMatch && !isIgnored(ignoreByLine, stmt.startLine, stmt.endLine, "NO_DROP_COLUMN")) {
      pushFinding(
        "NO_DROP_COLUMN",
        "error",
        lineOfIndex(raw, stmt.startLine, dropColMatch.index),
        "ALTER TABLE ... DROP COLUMN removes existing data and breaks older worker versions.",
        "Stop writing/reading the column first (expand-and-contract) instead of dropping it inline during a migration."
      );
    }

    // 3. TRUNCATE
    const truncateMatch = raw.match(/\bTRUNCATE\b/i);
    if (truncateMatch && !isIgnored(ignoreByLine, stmt.startLine, stmt.endLine, "NO_TRUNCATE")) {
      pushFinding(
        "NO_TRUNCATE",
        "error",
        lineOfIndex(raw, stmt.startLine, truncateMatch.index),
        "TRUNCATE wipes all rows in a table.",
        "Use targeted, audited cleanup queries with explicit WHERE clauses instead."
      );
    }

    // 4. DELETE FROM without WHERE
    const deleteMatch = raw.match(/\bDELETE\s+FROM\b/i);
    if (
      deleteMatch &&
      !/\bWHERE\b/i.test(compact) &&
      !isIgnored(ignoreByLine, stmt.startLine, stmt.endLine, "NO_UNBOUNDED_DELETE")
    ) {
      pushFinding(
        "NO_UNBOUNDED_DELETE",
        "error",
        lineOfIndex(raw, stmt.startLine, deleteMatch.index),
        "Unbounded DELETE FROM statement lacks a WHERE clause and will delete every row.",
        "Add a selective WHERE clause (or soft-delete flag) to avoid wiping live records."
      );
    }

    // 5. INSERT OR REPLACE / REPLACE INTO
    const replaceMatch = raw.match(
      /\b(?:INSERT\s+OR\s+REPLACE|REPLACE)\s+INTO\s+([`"[\]A-Za-z0-9_.]+)/i
    );
    if (replaceMatch) {
      const tableName = normalizeTableToken(replaceMatch[1]);
      if (
        !allowReplaceTables.has(tableName) &&
        !isIgnored(ignoreByLine, stmt.startLine, stmt.endLine, "NO_INSERT_OR_REPLACE")
      ) {
        pushFinding(
          "NO_INSERT_OR_REPLACE",
          "error",
          lineOfIndex(raw, stmt.startLine, replaceMatch.index),
          `REPLACE on table "${tableName}" deletes the existing row before inserting, silently wiping omitted columns and firing CASCADE deletes.`,
          "Use INSERT INTO ... ON CONFLICT(...) DO UPDATE SET ... to preserve existing columns safely."
        );
      }
    }

    // 6. Destructive PRAGMAs
    const pragmaFkOff = raw.match(/\bPRAGMA\s+foreign_keys\s*=\s*(?:OFF|0|FALSE)\b/i);
    const pragmaWritable = raw.match(/\bPRAGMA\s+writable_schema\s*=\s*(?:ON|1|TRUE)\b/i);
    const pragmaMatch = pragmaFkOff ?? pragmaWritable;
    if (pragmaMatch && !isIgnored(ignoreByLine, stmt.startLine, stmt.endLine, "NO_DESTRUCTIVE_PRAGMA")) {
      pushFinding(
        "NO_DESTRUCTIVE_PRAGMA",
        "error",
        lineOfIndex(raw, stmt.startLine, pragmaMatch.index),
        "Destructive PRAGMA disables SQLite integrity protections.",
        "Remove this PRAGMA and perform additive schema changes with constraints intact."
      );
    }

    // 7. ALTER TABLE ... ADD COLUMN ... NOT NULL without DEFAULT
    const addColMatch = raw.match(/\bALTER\s+TABLE\b[\s\S]*?\bADD\s+(?:COLUMN\s+)?/i);
    if (
      addColMatch &&
      /\bNOT\s+NULL\b/i.test(compact) &&
      !/\bDEFAULT\b/i.test(compact) &&
      !isIgnored(ignoreByLine, stmt.startLine, stmt.endLine, "ADD_COLUMN_NOT_NULL_NO_DEFAULT")
    ) {
      pushFinding(
        "ADD_COLUMN_NOT_NULL_NO_DEFAULT",
        strict ? "error" : "warning",
        lineOfIndex(raw, stmt.startLine, addColMatch.index),
        "ADD COLUMN with NOT NULL and no DEFAULT fails on non-empty tables in SQLite/D1.",
        "Provide a safe DEFAULT value or add the column as nullable first, backfill, then enforce constraints in application code."
      );
    }
  }

  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;

  return {
    file: filePath,
    findings,
    errors,
    warnings,
    passed: errors === 0,
  };
}

function collectSqlFiles(targetPath) {
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) return [targetPath];
  if (!stat.isDirectory()) return [];

  const results = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === ".wrangler") continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".sql")) {
        results.push(fullPath);
      }
    }
  };
  walk(targetPath);
  return results;
}

/**
 * Scans a single SQL file or recursively scans all *.sql files in a directory.
 */
export function scanSqlPath(targetPath, options = {}) {
  const resolved = path.resolve(targetPath);
  const files = collectSqlFiles(resolved);
  const allFindings = [];
  let totalErrors = 0;
  let totalWarnings = 0;

  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    const rel = files.length === 1 && path.resolve(file) === resolved ? targetPath : path.relative(process.cwd(), file);
    const result = scanSqlContent(content, rel || file, options);
    allFindings.push(...result.findings);
    totalErrors += result.errors;
    totalWarnings += result.warnings;
  }

  return {
    target: targetPath,
    filesScanned: files.length,
    findings: allFindings,
    errors: totalErrors,
    warnings: totalWarnings,
    passed: totalErrors === 0,
  };
}
