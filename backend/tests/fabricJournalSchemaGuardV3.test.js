import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  inspectFabricJournalSchemaV3 as inspect,
} from "../src/services/fabricJournalSchemaGuardV3.js";

import {
  migrateFabricSubmissionJournalV3 as migrate,
} from "../src/services/fabricSubmissionJournalMigrationV3.js";

function fixture() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      fabric_transaction_id TEXT
    );
  `);

  return db;
}

test("missing journal table is reported, not created", () => {
  const db = fixture();

  try {
    assert.deepEqual(inspect(db), {
      present: false,
      compatible: false,
    });

    assert.equal(
      db.prepare(`
        SELECT COUNT(*) n FROM sqlite_master
        WHERE name = 'fabric_submission_journal_v3'
      `).get().n,
      0
    );
  } finally {
    db.close();
  }
});

test("candidate migration passes inspection", () => {
  const db = fixture();

  try {
    migrate(db);

    assert.deepEqual(inspect(db), {
      present: true,
      compatible: true,
    });
  } finally {
    db.close();
  }
});

test("wrong column layout is rejected", () => {
  const db = fixture();

  try {
    db.exec(`
      CREATE TABLE fabric_submission_journal_v3 (
        referral_id TEXT PRIMARY KEY,
        transaction_id TEXT
      );
    `);

    assert.throws(
      () => inspect(db),
      /FABRIC_JOURNAL_SCHEMA_DRIFT/
    );
  } finally {
    db.close();
  }
});

test("missing immutable update trigger is rejected", () => {
  const db = fixture();

  try {
    migrate(db);

    db.exec(`
      DROP TRIGGER trg_fabric_journal_v3_no_update
    `);

    assert.throws(
      () => inspect(db),
      /FABRIC_JOURNAL_SCHEMA_DRIFT/
    );
  } finally {
    db.close();
  }
});

test("missing immutable delete trigger is rejected", () => {
  const db = fixture();

  try {
    migrate(db);

    db.exec(`
      DROP TRIGGER trg_fabric_journal_v3_no_delete
    `);

    assert.throws(
      () => inspect(db),
      /FABRIC_JOURNAL_SCHEMA_DRIFT/
    );
  } finally {
    db.close();
  }
});

test("missing foreign key is rejected", () => {
  const db = fixture();

  try {
    db.exec(`
      CREATE TABLE fabric_submission_journal_v3 (
        referral_id TEXT PRIMARY KEY,
        transaction_id TEXT NOT NULL UNIQUE
          CHECK (length(transaction_id) = 64),
        document_hash TEXT NOT NULL
          CHECK (length(document_hash) = 64),
        submission_timestamp TEXT NOT NULL,
        status TEXT NOT NULL
          CHECK (status = 'prepared'),
        created_at TEXT NOT NULL
      );

      CREATE TRIGGER trg_fabric_journal_v3_no_update
      BEFORE UPDATE ON fabric_submission_journal_v3
      BEGIN
        SELECT RAISE(ABORT, 'immutable');
      END;

      CREATE TRIGGER trg_fabric_journal_v3_no_delete
      BEFORE DELETE ON fabric_submission_journal_v3
      BEGIN
        SELECT RAISE(ABORT, 'immutable');
      END;
    `);

    assert.throws(
      () => inspect(db),
      /FABRIC_JOURNAL_SCHEMA_DRIFT/
    );
  } finally {
    db.close();
  }
});

test("inspection does not change existing journal", () => {
  const db = fixture();

  try {
    migrate(db);

    const before = db.prepare(`
      SELECT name, type, sql
      FROM sqlite_master
      WHERE name LIKE '%fabric%journal%'
      ORDER BY type, name
    `).all();

    inspect(db);

    const after = db.prepare(`
      SELECT name, type, sql
      FROM sqlite_master
      WHERE name LIKE '%fabric%journal%'
      ORDER BY type, name
    `).all();

    assert.deepEqual(after, before);
  } finally {
    db.close();
  }
});
