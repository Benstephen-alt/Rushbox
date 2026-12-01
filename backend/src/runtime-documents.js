import { readFile, writeFile, rename } from "node:fs/promises";

// PostgreSQL deployments keep identities and delivery/restaurant state in the
// same backed-up database as the ledger, never in an ephemeral container file.
export class RuntimeDocuments {
  constructor(store, directory) {
    this.store = store;
    this.directory = directory;
    this.postgres = store.database.kind === "postgres";
  }
  async read(id) {
    if (this.postgres) {
      const value = this.store.document(id);
      if (value === undefined)
        throw Object.assign(
          new Error("Import existing " + id + " data before production startup"),
          { code: "ENOENT" },
        );
      return value;
    }
    return JSON.parse(await readFile(new URL(id + ".json", this.directory), "utf8"));
  }
  async write(id, value, { create = false } = {}) {
    if (this.postgres) {
      if (create && this.store.document(id) !== undefined)
        throw new Error("Runtime document already exists");
      this.store.saveDocument(id, value);
      return;
    }
    const file = new URL(id + ".json", this.directory);
    if (create)
      return writeFile(file, JSON.stringify(value, null, 2), { flag: "wx", mode: 0o600 });
    const temporary = new URL(id + ".next.json", this.directory);
    await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
    await rename(temporary, file);
  }
}
