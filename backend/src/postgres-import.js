import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const stableRow = (row) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(row)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [
          key,
          value instanceof Uint8Array
            ? { binary: Buffer.from(value).toString("base64") }
            : value,
        ]),
    ),
  );
const tableHash = (rows) => digest(rows.map(stableRow).sort().join("\n"));
const quote = (name) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error("Invalid migration identifier");
  return '"' + name + '"';
};

// The operator must use a consistent, stopped-source snapshot. No source writes.
// The destination must be empty or exactly match the same completed import.
export function importSqliteSnapshot(
  destination,
  directory,
  { verifyOnly = false } = {},
) {
  const source = new DatabaseSync(join(directory, "rides.sqlite"), { readOnly: true });
  try {
    if (source.prepare("PRAGMA quick_check").get().quick_check !== "ok")
      throw new Error("Source SQLite integrity check failed");
    const accountsText = readFileSync(join(directory, "accounts.json"), "utf8");
    const stateText = readFileSync(join(directory, "state.json"), "utf8");
    const sourceKey = readFileSync(join(directory, "partner-encryption.key"));
    if (sourceKey.length !== 32)
      throw new Error("Source encryption key must be the existing 32-byte key");
    const encryptionKeySha256 = digest(sourceKey);
    const accounts = JSON.parse(accountsText),
      state = JSON.parse(stateText);
    if (
      !Array.isArray(accounts) ||
      !accounts.some((account) => account.role === "admin") ||
      !Array.isArray(state.orders) ||
      !Array.isArray(state.vendors)
    )
      throw new Error("Source accounts/state are incomplete");
    const names = source
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
      )
      .all()
      .map((row) => row.name);
    const targetColumns = destination.call("columns");
    const tables = names.map((name) => {
      const columns = source
        .prepare("PRAGMA table_info(" + quote(name) + ")")
        .all()
        .map((row) => row.name);
      if (
        !targetColumns[name] ||
        columns.some((column) => !targetColumns[name].includes(column)) ||
        targetColumns[name].length !== columns.length
      )
        throw new Error("Source/target schema mismatch for " + name);
      const rows = source
        .prepare(
          "SELECT rowid AS _rushbox_order,* FROM " + quote(name) + " ORDER BY rowid",
        )
        .all();
      const depends = source
        .prepare("PRAGMA foreign_key_list(" + quote(name) + ")")
        .all()
        .map((row) => row.table);
      return { name, columns, rows, depends, sha256: tableHash(rows) };
    });
    const sourceHash = digest(
      JSON.stringify(tables.map(({ name, sha256 }) => ({ name, sha256 }))) +
        digest(accountsText) +
        digest(stateText) +
        encryptionKeySha256,
    );
    const previous = destination.call(
      "get",
      "SELECT * FROM rushbox_data_imports WHERE id='sqlite-source'",
      [],
      true,
    );
    function verify() {
      for (const table of tables) {
        const rows = destination.call(
          "all",
          "SELECT " +
            ["_rushbox_order", ...table.columns].map(quote).join(",") +
            " FROM " +
            quote(table.name),
          [],
          true,
        );
        if (tableHash(rows) !== table.sha256)
          throw new Error("Verification mismatch for " + table.name);
      }
      const documents = destination.call(
        "all",
        "SELECT id,document FROM rushbox_documents WHERE id IN ('accounts','state')",
        [],
        true,
      );
      if (
        documents.find((row) => row.id === "accounts")?.document !== accountsText ||
        documents.find((row) => row.id === "state")?.document !== stateText
      )
        throw new Error("Runtime document verification mismatch");
    }
    if (previous) {
      if (previous.source_hash !== sourceHash)
        throw new Error(
          "Destination was imported from a different snapshot; no data was overwritten",
        );
      verify();
      return { ...JSON.parse(previous.report), alreadyImported: true };
    }
    if (verifyOnly) throw new Error("No matching completed import exists");
    for (const name of [
      ...Object.keys(targetColumns).filter(
        (name) => !["rushbox_schema_migrations", "rushbox_data_imports"].includes(name),
      ),
    ])
      if (
        destination.call("get", "SELECT count(*) AS count FROM " + quote(name), [], true)
          .count
      )
        throw new Error("Destination is not empty; no records were overwritten");
    destination.call("exec", "BEGIN", [], true);
    try {
      // Only this offline importer can disable immutable write triggers, inside
      // an all-or-nothing transaction. No superuser/session_replication_role used.
      for (const table of tables)
        destination.call(
          "exec",
          "ALTER TABLE " + quote(table.name) + " DISABLE TRIGGER USER",
          [],
          true,
        );
      const ordered = [],
        remaining = [...tables];
      while (remaining.length) {
        const index = remaining.findIndex((table) =>
          table.depends.every((name) => ordered.some((old) => old.name === name)),
        );
        if (index < 0) throw new Error("Unexpected cyclic foreign keys");
        ordered.push(remaining.splice(index, 1)[0]);
      }
      for (const table of ordered) {
        const columns = ["_rushbox_order", ...table.columns];
        const sql =
          "INSERT INTO " +
          quote(table.name) +
          " (" +
          columns.map(quote).join(",") +
          ") VALUES (" +
          columns.map((_, index) => "$" + (index + 1)).join(",") +
          ")";
        for (const row of table.rows)
          destination.call(
            "run",
            sql,
            columns.map((column) => row[column]),
            true,
          );
      }
      destination.call(
        "run",
        "INSERT INTO rushbox_documents (id,document) VALUES ($1,$2)",
        ["accounts", accountsText],
        true,
      );
      destination.call(
        "run",
        "INSERT INTO rushbox_documents (id,document) VALUES ($1,$2)",
        ["state", stateText],
        true,
      );
      verify();
      const invalid = destination.call(
        "get",
        "SELECT count(*) AS count FROM finance_journals j WHERE j.status='POSTED' AND ((SELECT count(*) FROM finance_lines WHERE journal_id=j.id)<2 OR (SELECT coalesce(sum(debit_kobo-credit_kobo),1) FROM finance_lines WHERE journal_id=j.id)<>0)",
        [],
        true,
      );
      if (invalid.count)
        throw new Error(
          "Source contains an unbalanced posted journal; import rolled back",
        );
      const mixed = destination.call(
        "get",
        "SELECT count(*) AS count FROM finance_lines l JOIN finance_journals j ON j.id=l.journal_id JOIN finance_accounts a ON a.id=l.account_id WHERE a.environment<>j.environment",
        [],
        true,
      );
      if (mixed.count)
        throw new Error(
          "Source contains mixed financial environments; import rolled back",
        );
      const negative = destination.call(
        "all",
        "SELECT a.id FROM finance_accounts a JOIN finance_lines l ON l.account_id=a.id JOIN finance_journals j ON j.id=l.journal_id WHERE a.protected=1 AND j.status='POSTED' GROUP BY a.id HAVING SUM(CASE WHEN a.normal_side='DEBIT' THEN l.debit_kobo-l.credit_kobo ELSE l.credit_kobo-l.debit_kobo END)<0",
        [],
        true,
      );
      if (negative.length)
        throw new Error("Source has negative protected balances; import rolled back");
      for (const table of tables) {
        destination.call(
          "exec",
          "ALTER TABLE " + quote(table.name) + " ENABLE TRIGGER USER",
          [],
          true,
        );
        for (const column of [
          "_rushbox_order",
          ...(table.name === "finance_lines" ? ["id"] : []),
        ])
          destination.call(
            "get",
            `SELECT setval(pg_get_serial_sequence($1,$2),GREATEST(COALESCE((SELECT MAX(${quote(column)}) FROM ${quote(table.name)}),0),1),EXISTS(SELECT 1 FROM ${quote(table.name)}))`,
            [table.name, column],
            true,
          );
      }
      const report = {
        sourceHash,
        encryptionKeySha256,
        tables: tables.map(({ name, rows, sha256 }) => ({
          name,
          count: rows.length,
          sha256,
        })),
        accounts: accounts.length,
        orders: state.orders.length,
        restaurants: state.vendors.length,
        verifiedAt: new Date().toISOString(),
      };
      destination.call(
        "run",
        "INSERT INTO rushbox_data_imports VALUES ($1,$2,$3,$4)",
        ["sqlite-source", sourceHash, Date.now(), JSON.stringify(report)],
        true,
      );
      destination.call("exec", "COMMIT", [], true);
      return report;
    } catch (error) {
      // Report the original failure even if the rollback itself fails (for example
      // after a lost connection, where PostgreSQL discards the transaction anyway).
      try {
        destination.call("exec", "ROLLBACK", [], true);
      } catch {}
      throw error;
    }
  } finally {
    source.close();
  }
}
