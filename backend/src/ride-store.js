import { PostgresDatabase, testPostgresOptions } from "./postgres-database.js";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { packageDefaults } from "./package-rules.js";

export class RideStore {
  constructor(filename) {
    const testing = process.env.RUSHBOX_TEST_POSTGRES_URL;
    const connection =
      testing || (filename !== ":memory:" ? process.env.DATABASE_URL : null);
    if (connection) {
      this.database = new PostgresDatabase(
        connection,
        testing ? testPostgresOptions() : {},
      );
      return;
    }
    this.database = new DatabaseSync(filename);
    this.database.exec(
      "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;",
    );
    this.database.exec(
      readFileSync(new URL("../migrations/001_rides.sql", import.meta.url), "utf8"),
    );
    this.database.exec(
      readFileSync(new URL("../migrations/002_packages.sql", import.meta.url), "utf8"),
    );
    this.database.exec(
      readFileSync(new URL("../migrations/003_partners.sql", import.meta.url), "utf8"),
    );
    this.database.exec(
      readFileSync(new URL("../migrations/004_admin.sql", import.meta.url), "utf8"),
    );
    this.database.exec(
      readFileSync(
        new URL("../migrations/005_mobile_sessions.sql", import.meta.url),
        "utf8",
      ),
    );
    this.database.exec(
      readFileSync(
        new URL("../migrations/006_ride_sharing.sql", import.meta.url),
        "utf8",
      ),
    );
    this.database.exec(
      readFileSync(new URL("../migrations/007_payments.sql", import.meta.url), "utf8"),
    );
    this.database.exec(
      readFileSync(
        new URL("../migrations/008_phone_verification.sql", import.meta.url),
        "utf8",
      ),
    );
    this.database.exec(
      readFileSync(
        new URL("../migrations/009_financial_accounts.sql", import.meta.url),
        "utf8",
      ),
    );
    this.database.exec(
      readFileSync(
        new URL("../migrations/010_finance_owner_index.sql", import.meta.url),
        "utf8",
      ),
    );
    this.database.exec(
      readFileSync(
        new URL("../migrations/011_paystack_checkout.sql", import.meta.url),
        "utf8",
      ),
    );
    this.database.exec(
      readFileSync(
        new URL("../migrations/012_password_recovery.sql", import.meta.url),
        "utf8",
      ),
    );
    this.database.exec(
      readFileSync(new URL("../migrations/013_admin_rbac.sql", import.meta.url), "utf8"),
    );
    this.database.exec(
      readFileSync(
        new URL("../migrations/014_errand_voice_notes.sql", import.meta.url),
        "utf8",
      ),
    );
  }

  document(id) {
    const row = this.database
      .prepare("SELECT document FROM rushbox_documents WHERE id=?")
      .get(id);
    return row ? JSON.parse(row.document) : undefined;
  }
  saveDocument(id, value) {
    this.database
      .prepare(
        "INSERT INTO rushbox_documents (id,document) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document",
      )
      .run(id, JSON.stringify(value));
  }
  read() {
    const documents = (table) =>
      this.database
        .prepare(`SELECT document FROM ${table}`)
        .all()
        .map((row) => JSON.parse(row.document));
    return {
      rides: documents("rides"),
      ledger: documents("ride_ledger"),
      messages: documents("ride_messages"),
      packages: documents("package_deliveries"),
      packageMessages: documents("package_messages"),
      packageSettings: {
        ...structuredClone(packageDefaults),
        ...documents("package_settings")[0],
      },
      settings: documents("ride_settings")[0] || {
        commission: 0.15,
        zones: [],
        fares: null,
      },
    };
  }

  transaction(operation) {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const state = this.read();
      const result = operation(state);
      const saveRide = this.database.prepare(
        "INSERT INTO rides VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET driver_id=excluded.driver_id, status=excluded.status, document=excluded.document",
      );
      for (const ride of state.rides)
        saveRide.run(
          ride.id,
          ride.customerId,
          ride.driverId,
          ride.status,
          ride.requestId,
          JSON.stringify(ride),
        );
      const savePackage = this.database.prepare(
        "INSERT INTO package_deliveries VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET rider_id=excluded.rider_id, status=excluded.status, return_status=excluded.return_status, document=excluded.document",
      );
      for (const delivery of state.packages)
        savePackage.run(
          delivery.id,
          delivery.customerId,
          delivery.riderId,
          delivery.status,
          delivery.returnStatus || "NONE",
          delivery.requestId,
          JSON.stringify(delivery),
        );
      for (const link of state.photoLinks || [])
        this.database
          .prepare(
            "UPDATE package_photos SET delivery_id = ? WHERE id = ? AND owner_id = ? AND delivery_id IS NULL",
          )
          .run(link.deliveryId, link.id, link.ownerId);
      const savePackageMessage = this.database.prepare(
        "INSERT OR IGNORE INTO package_messages VALUES (?, ?, ?)",
      );
      for (const message of state.packageMessages)
        savePackageMessage.run(message.id, message.deliveryId, JSON.stringify(message));
      this.database
        .prepare(
          "INSERT INTO package_settings VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET document=excluded.document",
        )
        .run(JSON.stringify(state.packageSettings));
      const saveLedger = this.database.prepare(
        "INSERT OR IGNORE INTO ride_ledger VALUES (?, ?, ?)",
      );
      for (const entry of state.ledger)
        saveLedger.run(entry.id, entry.operationKey, JSON.stringify(entry));
      const saveMessage = this.database.prepare(
        "INSERT OR IGNORE INTO ride_messages VALUES (?, ?, ?)",
      );
      for (const message of state.messages)
        saveMessage.run(message.id, message.rideId, JSON.stringify(message));
      this.database
        .prepare(
          "INSERT INTO ride_settings VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET document=excluded.document",
        )
        .run(JSON.stringify(state.settings));
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  close() {
    this.database.close();
  }
}
