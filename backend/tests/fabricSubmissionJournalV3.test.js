import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  prepareFabricSubmissionV3,
  findFabricSubmissionV3,
} from "../src/services/fabricSubmissionJournalV3.js";

const REF = "REF-SYNTH-001";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-11-18T10:00:00.000Z";

function setup({
  referralStatus = "pending_ledger",
  hash = HASH,
} = {}) {
  const db = new Database(":memory:");

  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      status TEXT NOT NULL
    );

    CREATE TABLE fabric_submission_journal_v3 (
      referral_id TEXT PRIMARY KEY,
      transaction_id TEXT NOT NULL UNIQUE,
      document_hash TEXT NOT NULL,
      submission_timestamp TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status = 'prepared'),
      FOREIGN KEY (referral_id)
        REFERENCES referral_registry(referral_id)
    );
  `);

  db.prepare(`
    INSERT INTO referral_registry VALUES (?, ?, ?)
  `).run(REF, hash, referralStatus);

  return db;
}

function input(changes = {}) {
  return {
    referralId: REF,
    transactionId: TX,
    documentHash: HASH,
    timestamp: TIME,
    ...changes,
  };
}

function count(db) {
  return db.prepare(`
    SELECT COUNT(*) AS n
    FROM fabric_submission_journal_v3
  `).get().n;
}

test("valid pending referral receives pre-submit journal", () => {
  const db = setup();
  try {
    const result = prepareFabricSubmissionV3(db, input());

    assert.equal(result.status, "prepared");
    assert.equal(result.allowRegistryCommit, false);
    assert.equal(result.allowFabricRetry, false);
    assert.equal(count(db), 1);

    const record = findFabricSubmissionV3(db, REF);

    assert.equal(record.transaction_id, TX);
    assert.equal(record.document_hash, HASH);
    assert.equal(record.submission_timestamp, TIME);

    assert.equal(
      db.prepare(`
        SELECT status FROM referral_registry
        WHERE referral_id = ?
      `).get(REF).status,
      "pending_ledger"
    );
  } finally {
    db.close();
  }
});

test("duplicate journal cannot overwrite TxID", () => {
  const db = setup();
  try {
    prepareFabricSubmissionV3(db, input());

    assert.throws(
      () => prepareFabricSubmissionV3(
        db,
        input({ transactionId: "c".repeat(64) })
      ),
      e => e.code?.startsWith("SQLITE_CONSTRAINT")
    );

    assert.equal(findFabricSubmissionV3(db, REF).transaction_id, TX);
    assert.equal(count(db), 1);
  } finally {
    db.close();
  }
});

test("missing referral cannot create journal", () => {
  const db = setup();
  try {
    assert.throws(
      () => prepareFabricSubmissionV3(
        db,
        input({ referralId: "REF-UNKNOWN" })
      ),
      /REFERRAL_NOT_FOUND/
    );
    assert.equal(count(db), 0);
  } finally {
    db.close();
  }
});

test("pending_storage cannot prepare Fabric submission", () => {
  const db = setup({ referralStatus: "pending_storage" });
  try {
    assert.throws(
      () => prepareFabricSubmissionV3(db, input()),
      /REFERRAL_NOT_PENDING_LEDGER/
    );
    assert.equal(count(db), 0);
  } finally {
    db.close();
  }
});

test("committed referral cannot prepare another submission", () => {
  const db = setup({ referralStatus: "committed" });
  try {
    assert.throws(
      () => prepareFabricSubmissionV3(db, input()),
      /REFERRAL_NOT_PENDING_LEDGER/
    );
    assert.equal(count(db), 0);
  } finally {
    db.close();
  }
});

test("document hash mismatch prevents journal write", () => {
  const db = setup({ hash: "d".repeat(64) });
  try {
    assert.throws(
      () => prepareFabricSubmissionV3(db, input()),
      /REFERRAL_DOCUMENT_HASH_MISMATCH/
    );
    assert.equal(count(db), 0);
  } finally {
    db.close();
  }
});

test("invalid transaction ID fails closed", () => {
  const db = setup();
  try {
    assert.throws(
      () => prepareFabricSubmissionV3(
        db,
        input({ transactionId: "synthetic-tx" })
      ),
      /INVALID_FABRIC_SUBMISSION_METADATA/
    );
    assert.equal(count(db), 0);
  } finally {
    db.close();
  }
});

test("same transaction ID cannot be assigned to another referral", () => {
  const db = setup();
  try {
    db.prepare(`
      INSERT INTO referral_registry VALUES (?, ?, ?)
    `).run("REF-SYNTH-002", HASH, "pending_ledger");

    prepareFabricSubmissionV3(db, input());

    assert.throws(
      () => prepareFabricSubmissionV3(
        db,
        input({ referralId: "REF-SYNTH-002" })
      ),
      e => e.code?.startsWith("SQLITE_CONSTRAINT")
    );

    assert.equal(count(db), 1);
  } finally {
    db.close();
  }
});

test("missing journal lookup returns null", () => {
  const db = setup();
  try {
    assert.equal(findFabricSubmissionV3(db, REF), null);
  } finally {
    db.close();
  }
});

test("journal does not persist patient identifier", () => {
  const db = setup();
  try {
    prepareFabricSubmissionV3(db, input());

    const columns = db.prepare(`
      PRAGMA table_info(fabric_submission_journal_v3)
    `).all().map(c => c.name);

    assert.equal(columns.includes("patient_id"), false);
    assert.equal(columns.includes("patientId"), false);
  } finally {
    db.close();
  }
});
