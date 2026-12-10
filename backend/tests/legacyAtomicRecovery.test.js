import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  finalizeVerifiedLegacyReferral,
} from "../src/services/legacyAtomicRecovery.js";

const id = "RECOVERY_TEST_001";
const hash = "a".repeat(64);
const txid = "b".repeat(64);

const evidence = {
  verified: true,
  referralId: id,
  documentHash: hash,
  transactionId: txid,
  channel: "referralchannel",
  chaincode: "rujukan",
  functionName: "CreateReferral",
  validationCode: 0,
  matchCount: 1,
};

function fixture() {
  const db = new Database(":memory:");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      document_hash TEXT NOT NULL,
      fabric_transaction_id TEXT,
      updated_at TEXT
    );
  `);

  db.prepare(`
    INSERT INTO referral_registry
      (referral_id, status, document_hash)
    VALUES (?, 'pending_ledger', ?)
  `).run(id, hash);

  return db;
}

test("verified evidence commits atomically", () => {
  const db = fixture();

  try {
    const result = finalizeVerifiedLegacyReferral(
      db, { referralId: id, documentHash: hash, evidence }
    );

    const row = db.prepare(`
      SELECT status, fabric_transaction_id
      FROM referral_registry WHERE referral_id = ?
    `).get(id);

    assert.equal(result.status, "committed");
    assert.equal(row.status, "committed");
    assert.equal(row.fabric_transaction_id, txid);
  } finally {
    db.close();
  }
});

test("second finalization cannot overwrite commit", () => {
  const db = fixture();

  try {
    finalizeVerifiedLegacyReferral(
      db, { referralId: id, documentHash: hash, evidence }
    );

    const second = finalizeVerifiedLegacyReferral(
      db, { referralId: id, documentHash: hash, evidence }
    );

    assert.equal(second.status, "state_conflict");
  } finally {
    db.close();
  }
});

test("hash mismatch cannot commit", () => {
  const db = fixture();

  try {
    const result = finalizeVerifiedLegacyReferral(db, {
      referralId: id,
      documentHash: "c".repeat(64),
      evidence,
    });

    assert.equal(result.status, "rejected");

    const row = db.prepare(`
      SELECT status FROM referral_registry
      WHERE referral_id = ?
    `).get(id);

    assert.equal(row.status, "pending_ledger");
  } finally {
    db.close();
  }
});

test("invalid transaction evidence cannot commit", () => {
  const db = fixture();

  try {
    const result = finalizeVerifiedLegacyReferral(db, {
      referralId: id,
      documentHash: hash,
      evidence: {
        ...evidence,
        validationCode: 11,
      },
    });

    assert.equal(result.status, "rejected");
  } finally {
    db.close();
  }
});

test("ambiguous matches cannot commit", () => {
  const db = fixture();

  try {
    const result = finalizeVerifiedLegacyReferral(db, {
      referralId: id,
      documentHash: hash,
      evidence: {
        ...evidence,
        matchCount: 2,
      },
    });

    assert.equal(result.status, "rejected");
  } finally {
    db.close();
  }
});

test("transaction ID cannot be reused by another referral", () => {
  const db = fixture();

  try {
    db.prepare(`
      INSERT INTO referral_registry
      (referral_id, status, document_hash, fabric_transaction_id)
      VALUES (?, 'committed', ?, ?)
    `).run("OTHER_REFERRAL", "c".repeat(64), txid);

    const result = finalizeVerifiedLegacyReferral(db, {
      referralId: id,
      documentHash: hash,
      evidence,
    });

    assert.equal(result.reason, "TXID_ALREADY_ASSIGNED");
  } finally {
    db.close();
  }
});
