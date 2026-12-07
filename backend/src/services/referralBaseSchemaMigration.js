/**
 * Base referral schema required by NexusMed M15-M17.
 *
 * Explicit invocation only.
 * No database connection on import.
 * No seed data or automatic migration.
 *
 * Intended for a new isolated staging database.
 * Existing databases require a separate compatibility review.
 */

export function migrateReferralBaseSchema(db) {
  if (
    !db ||
    typeof db.prepare !== "function" ||
    typeof db.transaction !== "function"
  ) {
    throw new Error("BASE_SCHEMA_INVALID_DATABASE");
  }

  return db.transaction(() => {
    const existing = db.prepare(`
      SELECT name
      FROM sqlite_master
      WHERE type = 'table'
        AND name IN (
          'departments',
          'user_department_assignments',
          'referral_registry'
        )
    `).all();

    if (existing.length !== 0) {
      throw new Error("BASE_SCHEMA_ALREADY_EXISTS");
    }

    for (const table of [
      "institutions",
      "users",
      "role_assignments",
      "audit_logs",
    ]) {
      const found = db.prepare(`
        SELECT 1 FROM sqlite_master
        WHERE type = 'table' AND name = ?
      `).get(table);

      if (!found) {
        throw new Error("BASE_AUTH_SCHEMA_MISSING");
      }
    }

    db.exec(`
      CREATE TABLE departments (
        id TEXT PRIMARY KEY,
        institution_id TEXT NOT NULL
          REFERENCES institutions(id),
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active'
          CHECK (status IN ('active', 'inactive')),
        UNIQUE (institution_id, id)
      );

      CREATE TABLE user_department_assignments (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        department_id TEXT NOT NULL
          REFERENCES departments(id),
        assigned_at TEXT NOT NULL
          DEFAULT CURRENT_TIMESTAMP,
        revoked_at TEXT
      );

      CREATE UNIQUE INDEX
        idx_active_department_membership
      ON user_department_assignments(
        user_id, department_id
      )
      WHERE revoked_at IS NULL;

      CREATE TABLE referral_registry (
        referral_id TEXT PRIMARY KEY,
        sender_institution_id TEXT NOT NULL
          REFERENCES institutions(id),
        receiver_institution_id TEXT NOT NULL
          REFERENCES institutions(id),
        target_department_id TEXT NOT NULL,
        document_hash TEXT NOT NULL,
        status TEXT NOT NULL
          CHECK (
            status IN (
              'pending_storage',
              'pending_ledger',
              'committed'
            )
          ),
        fabric_transaction_id TEXT,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,

        FOREIGN KEY (
          receiver_institution_id,
          target_department_id
        ) REFERENCES departments(institution_id, id)
      );

      CREATE INDEX idx_referral_receiver
      ON referral_registry(
        receiver_institution_id,
        target_department_id
      );
    `);

    return Object.freeze({
      applied: true,
      stagingDataSeeded: false,
    });
  }).immediate();
}
