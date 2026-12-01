// Restricted compatibility dialect for RushBox's existing prepared statements.
// Values remain parameters; only trusted, repository-owned SQL is rewritten.
export function postgresSql(source, columns = {}) {
  let sql = source.replace(/\bBEGIN\s+(IMMEDIATE|EXCLUSIVE)\b/gi, "BEGIN");
  sql = sql.replace(
    /json_extract\(\s*(\w+(?:\.\w+)?)\s*,\s*'\$\.([\w.]+)'\s*\)/gi,
    (_match, column, path) => {
      const expression = `(${column}::jsonb #>> '{${path.split(".").join(",")}}')`;
      return path === "expiresAt" ? `CAST(${expression} AS BIGINT)` : expression;
    },
  );
  sql = sql.replace(/\browid\b/g, "_rushbox_order");
  sql = sql.replace(/\bwindow\b/g, '"window"');
  const ignore = /\bINSERT OR IGNORE\b/i.test(sql);
  sql = sql.replace(/\bINSERT OR IGNORE\b/gi, "INSERT");
  sql = sql.replace(/\bINSERT INTO\s+(\w+)\s+VALUES\b/i, (_match, table) => {
    if (!columns[table]) throw new Error("Unknown prepared-statement table");
    return `INSERT INTO ${table} (${columns[table].map((name) => `"${name}"`).join(",")}) VALUES`;
  });
  if (ignore && !/\bON CONFLICT\b/i.test(sql))
    sql = sql.replace(/;?\s*$/, " ON CONFLICT DO NOTHING");
  sql = sql.replace(/\?\s+IS NULL/gi, "CAST(? AS TEXT) IS NULL");
  sql = sql.replace(/\bAS\s+([a-z]\w*[A-Z]\w*)/g, 'AS "$1"');
  let quoted = false,
    identifier = false,
    index = 0,
    result = "";
  for (let position = 0; position < sql.length; position++) {
    const char = sql[position];
    if (char === "'" && !identifier) {
      if (quoted && sql[position + 1] === "'") {
        result += "''";
        position++;
        continue;
      }
      quoted = !quoted;
    }
    if (char === '"' && !quoted) identifier = !identifier;
    result += char === "?" && !quoted && !identifier ? "$" + ++index : char;
  }
  return result;
}
