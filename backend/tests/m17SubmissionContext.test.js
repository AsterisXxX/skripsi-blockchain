import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  migrateSubmissionContextM17,
  persistSubmissionContextM17,
} from "../src/services/fabricSubmissionContextM17.js";

const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const ID = "M17CTX001";
const TIME = "2026-11-26T02:00:00.000Z";

function setup({
  status = "pending_ledger",
  admissionHash = HASH,
} = {}) {
  const db = new Database(":memory:");

  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      status TEXT NOT NULL
    );

    CREATE TABLE fabric_submission_admission_candidate_v3 (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL
    );

    CREATE TABLE fabric_submission_ownership_txid_candidate_v3 (
      referral_id TEXT PRIMARY KEY,
      transaction_id TEXT NOT NULL
    );
  `);

  db.prepare(`
    INSERT INTO referral_registry VALUES (?, ?, ?)
  `).run(ID, HASH, status);

  if (admissionHash) {
    db.prepare(`
      INSERT INTO fabric_submission_admission_candidate_v3
      VALUES (?, ?)
    `).run(ID, admissionHash);
  }

  migrateSubmissionContextM17(db);

  return db;
}

function persist(db, changes = {}) {
  return persistSubmissionContextM17(db, {
    referralId: ID,
    documentHash: HASH,
    patientId: "SYNTHETIC001",
    timestamp: TIME,
    ...changes,
  });
}

test("C7 metadata persists before TxID claim", () => {
  const db = setup();
  try {
    assert.equal(persist(db).status, "persisted");

    const row = db.prepare(`
      SELECT patient_id, submitted_timestamp
      FROM fabric_submission_context_m17
      WHERE referral_id = ?
    `).get(ID);

    assert.equal(row.patient_id, "SYNTHETIC001");
    assert.equal(row.submitted_timestamp, TIME);
  } finally {
    db.close();
  }
});

test("C7 rejects missing admission", () => {
  const db = setup({ admissionHash: null });
  try {
    assert.throws(() => persist(db));
  } finally {
    db.close();
  }
});

test("C7 rejects incorrect admission hash", () => {
  const db = setup({
    admissionHash: "c".repeat(64),
  });
  try {
    assert.throws(() => persist(db));
  } finally {
    db.close();
  }
});

test("C7 rejects existing TxID ownership", () => {
  const db = setup();
  try {
    db.prepare(`
      INSERT INTO fabric_submission_ownership_txid_candidate_v3
      VALUES (?, ?)
    `).run(ID, TX);

    assert.throws(() => persist(db));
  } finally {
    db.close();
  }
});

test("C7 rejects duplicate metadata enrollment", () => {
  const db = setup();
  try {
    persist(db);
    assert.throws(() => persist(db));
  } finally {
    db.close();
  }
});

test("C7 metadata cannot be updated or deleted", () => {
  const db = setup();
  try {
    persist(db);

    assert.throws(() => db.prepare(`
      UPDATE fabric_submission_context_m17
      SET patient_id = 'CHANGED'
      WHERE referral_id = ?
    `).run(ID));

    assert.throws(() => db.prepare(`
      DELETE FROM fabric_submission_context_m17
      WHERE referral_id = ?
    `).run(ID));
  } finally {
    db.close();
  }
});

test("C7 rejects invalid patient ID", () => {
  const db = setup();
  try {
    assert.throws(() => persist(db, {
      patientId: "not a valid id",
    }));
  } finally {
    db.close();
  }
});
