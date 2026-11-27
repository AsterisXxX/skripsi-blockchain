import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  inspectRegistryCommitReadinessM17,
} from "../src/services/fabricRegistryFinalityGuardM17.js";

function fixture({
  registryStatus = "pending_ledger",
  registryHash = "a".repeat(64),
  admissionHash = registryHash,
  ownershipHash = registryHash,
  txId = "b".repeat(64),
  owner = "legacy",
  committedTxId = null,
} = {}) {
  const db = new Database(":memory:");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      fabric_transaction_id TEXT
    );

    CREATE TABLE fabric_submission_admission_candidate_v3 (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL
    );

    CREATE TABLE fabric_submission_ownership_txid_candidate_v3 (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      transaction_id TEXT NOT NULL,
      owner TEXT NOT NULL
    );
  `);

  db.prepare(`
    INSERT INTO referral_registry VALUES (?, ?, ?, ?)
  `).run("M17REF001", registryHash, registryStatus, committedTxId);

  if (admissionHash !== null) {
    db.prepare(`
      INSERT INTO fabric_submission_admission_candidate_v3
      VALUES (?, ?)
    `).run("M17REF001", admissionHash);
  }

  if (ownershipHash !== null) {
    db.prepare(`
      INSERT INTO fabric_submission_ownership_txid_candidate_v3
      VALUES (?, ?, ?, ?)
    `).run("M17REF001", ownershipHash, txId, owner);
  }

  return db;
}

test("C6.2 consistent pending ownership is ready but cannot commit", () => {
  const db = fixture();
  try {
    const result =
      inspectRegistryCommitReadinessM17(db, "M17REF001");

    assert.equal(result.ready, true);
    assert.equal(result.allowRegistryCommit, false);
    assert.equal(result.allowFabricRetry, false);
    assert.equal(result.transactionId, "b".repeat(64));
  } finally {
    db.close();
  }
});

test("C6.2 admission hash mismatch is blocked", () => {
  const db = fixture({ admissionHash: "c".repeat(64) });
  try {
    assert.equal(
      inspectRegistryCommitReadinessM17(db, "M17REF001").ready,
      false
    );
  } finally {
    db.close();
  }
});

test("C6.2 ownership hash mismatch is blocked", () => {
  const db = fixture({ ownershipHash: "c".repeat(64) });
  try {
    assert.equal(
      inspectRegistryCommitReadinessM17(db, "M17REF001").ready,
      false
    );
  } finally {
    db.close();
  }
});

test("C6.2 missing ownership is blocked", () => {
  const db = fixture({ ownershipHash: null });
  try {
    assert.equal(
      inspectRegistryCommitReadinessM17(db, "M17REF001").ready,
      false
    );
  } finally {
    db.close();
  }
});

test("C6.2 already committed registry is blocked", () => {
  const db = fixture({
    registryStatus: "committed",
    committedTxId: "b".repeat(64),
  });
  try {
    assert.equal(
      inspectRegistryCommitReadinessM17(db, "M17REF001").ready,
      false
    );
  } finally {
    db.close();
  }
});

test("C6.2 readiness inspection never writes SQLite", () => {
  const db = fixture();
  try {
    const before = db.prepare(`
      SELECT status, fabric_transaction_id
      FROM referral_registry
      WHERE referral_id = 'M17REF001'
    `).get();

    inspectRegistryCommitReadinessM17(db, "M17REF001");

    const after = db.prepare(`
      SELECT status, fabric_transaction_id
      FROM referral_registry
      WHERE referral_id = 'M17REF001'
    `).get();

    assert.deepEqual(after, before);
  } finally {
    db.close();
  }
});
