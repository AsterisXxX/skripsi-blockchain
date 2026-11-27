import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  migrateFabricSubmissionJournalV3,
} from "../src/services/fabricSubmissionJournalMigrationV3.js";

import {
  prepareFabricSubmissionV3,
  findFabricSubmissionV3,
} from "../src/services/fabricSubmissionJournalV3.js";

const EXISTING_MIGRATION = fileURLToPath(
  new URL(
    "../scripts/migrate-referral-registry.mjs",
    import.meta.url
  )
);

const REF = "REF-SYNTH-MIGRATION";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-11-18T12:00:00.000Z";

function fixture(callback) {
  const dir = mkdtempSync(
    join(tmpdir(), "nexusmed-m15-schema-")
  );

  const path = join(dir, "isolated.db");
  let db;

  try {
    db = new Database(path);
    db.pragma("foreign_keys = ON");
    db.pragma("journal_mode = WAL");

    // Only prerequisites required by the real
    // referral migration's foreign keys.
    db.exec(`
      CREATE TABLE institutions (
        id TEXT PRIMARY KEY
      );

      CREATE TABLE departments (
        institution_id TEXT NOT NULL,
        id TEXT NOT NULL,
        PRIMARY KEY(institution_id, id),
        FOREIGN KEY(institution_id)
          REFERENCES institutions(id)
      );
    `);

    db.prepare(
      "INSERT INTO institutions(id) VALUES (?)"
    ).run("org1");

    db.prepare(
      "INSERT INTO institutions(id) VALUES (?)"
    ).run("org2");

    db.prepare(`
      INSERT INTO departments(institution_id, id)
      VALUES (?, ?)
    `).run("org2", "poli_umum_org2");

    db.close();
    db = null;

    // Executes the EXISTING M14 migration,
    // but only against the temporary database.
    execFileSync(process.execPath, [
      EXISTING_MIGRATION,
      path,
    ], {
      stdio: "pipe",
      timeout: 10000,
    });

    db = new Database(path, {
      fileMustExist: true,
    });

    db.pragma("foreign_keys = ON");

    return callback(db);
  } finally {
    if (db?.open) db.close();

    rmSync(dir, {
      recursive: true,
      force: true,
    });
  }
}

function insertReferral(db, status = "pending_ledger") {
  db.prepare(`
    INSERT INTO referral_registry (
      referral_id,
      sender_institution_id,
      receiver_institution_id,
      target_department_id,
      document_hash,
      status
    )
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    REF,
    "org1",
    "org2",
    "poli_umum_org2",
    HASH,
    status
  );
}

function prepare(db) {
  return prepareFabricSubmissionV3(db, {
    referralId: REF,
    transactionId: TX,
    documentHash: HASH,
    timestamp: TIME,
  });
}

test("candidate migration accepts real M14 schema", () => {
  fixture(db => {
    const result = migrateFabricSubmissionJournalV3(db);

    assert.equal(result.applied, true);
    assert.equal(
      result.destructiveRollbackAllowed,
      false
    );

    assert.equal(
      db.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name = 'fabric_submission_journal_v3'
      `).get().name,
      "fabric_submission_journal_v3"
    );
  });
});

test("real registry supports candidate journal preparation", () => {
  fixture(db => {
    migrateFabricSubmissionJournalV3(db);
    insertReferral(db);

    const result = prepare(db);
    const found = findFabricSubmissionV3(db, REF);

    assert.equal(result.status, "prepared");
    assert.equal(found.transaction_id, TX);
    assert.equal(found.document_hash, HASH);
    assert.equal(result.allowRegistryCommit, false);

    assert.equal(
      db.prepare(`
        SELECT status FROM referral_registry
        WHERE referral_id = ?
      `).get(REF).status,
      "pending_ledger"
    );
  });
});

test("unknown referral blocked by foreign key", () => {
  fixture(db => {
    migrateFabricSubmissionJournalV3(db);

    assert.throws(() => {
      db.prepare(`
        INSERT INTO fabric_submission_journal_v3 (
          referral_id,
          transaction_id,
          document_hash,
          submission_timestamp,
          status
        ) VALUES (?, ?, ?, ?, 'prepared')
      `).run(
        "REF-UNKNOWN",
        TX,
        HASH,
        TIME
      );
    }, error => error.code === "SQLITE_CONSTRAINT_FOREIGNKEY");
  });
});

test("journal remains immutable after preparation", () => {
  fixture(db => {
    migrateFabricSubmissionJournalV3(db);
    insertReferral(db);
    prepare(db);

    assert.throws(() => {
      db.prepare(`
        UPDATE fabric_submission_journal_v3
        SET transaction_id = ?
        WHERE referral_id = ?
      `).run("c".repeat(64), REF);
    }, /Fabric submission journal is immutable/);

    assert.throws(() => {
      db.prepare(`
        DELETE FROM fabric_submission_journal_v3
        WHERE referral_id = ?
      `).run(REF);
    }, /Fabric submission journal cannot be deleted/);

    assert.equal(
      findFabricSubmissionV3(db, REF).transaction_id,
      TX
    );
  });
});

test("migration is idempotent and retains evidence", () => {
  fixture(db => {
    migrateFabricSubmissionJournalV3(db);
    insertReferral(db);
    prepare(db);

    migrateFabricSubmissionJournalV3(db);

    assert.equal(
      findFabricSubmissionV3(db, REF).transaction_id,
      TX
    );
  });
});

test("invalid registry schema fails before migration", () => {
  const db = new Database(":memory:");

  try {
    assert.throws(
      () => migrateFabricSubmissionJournalV3(db),
      /JOURNAL_MIGRATION_REGISTRY_SCHEMA_MISMATCH/
    );

    assert.equal(
      db.prepare(`
        SELECT COUNT(*) AS n FROM sqlite_master
        WHERE name = 'fabric_submission_journal_v3'
      `).get().n,
      0
    );
  } finally {
    db.close();
  }
});

test("journal migration preserves M14 integrity", () => {
  fixture(db => {
    migrateFabricSubmissionJournalV3(db);
    insertReferral(db);
    prepare(db);

    assert.equal(
      db.pragma("integrity_check", {
        simple: true,
      }),
      "ok"
    );

    assert.deepEqual(
      db.pragma("foreign_key_check"),
      []
    );
  });
});
