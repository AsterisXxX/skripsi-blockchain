import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  finalizeVerifiedLegacyReferral,
} from "../src/services/legacyAtomicRecovery.js";

const id = "RECOVERY_NEGATIVE_001";
const hash = "a".repeat(64);
const txid = "b".repeat(64);

const validEvidence = {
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

function state(db) {
  return db.prepare(`
    SELECT status, fabric_transaction_id
    FROM referral_registry
    WHERE referral_id = ?
  `).get(id);
}

test("missing verified flag cannot finalize", () => {
  const db = fixture();
  try {
    const result = finalizeVerifiedLegacyReferral(db, {
      referralId: id,
      documentHash: hash,
      evidence: {
        ...validEvidence,
        verified: false,
      },
    });

    assert.equal(result.status, "rejected");
    assert.deepEqual(state(db), {
      status: "pending_ledger",
      fabric_transaction_id: null,
    });
  } finally {
    db.close();
  }
});

test("wrong channel cannot finalize", () => {
  const db = fixture();
  try {
    const result = finalizeVerifiedLegacyReferral(db, {
      referralId: id,
      documentHash: hash,
      evidence: {
        ...validEvidence,
        channel: "otherchannel",
      },
    });

    assert.equal(result.status, "rejected");
    assert.equal(state(db).status, "pending_ledger");
  } finally {
    db.close();
  }
});

test("wrong chaincode cannot finalize", () => {
  const db = fixture();
  try {
    const result = finalizeVerifiedLegacyReferral(db, {
      referralId: id,
      documentHash: hash,
      evidence: {
        ...validEvidence,
        chaincode: "other",
      },
    });

    assert.equal(result.status, "rejected");
    assert.equal(state(db).status, "pending_ledger");
  } finally {
    db.close();
  }
});

test("registry state change prevents finalization", () => {
  const db = fixture();
  try {
    db.prepare(`
      UPDATE referral_registry
      SET status = 'pending_storage'
      WHERE referral_id = ?
    `).run(id);

    const result = finalizeVerifiedLegacyReferral(db, {
      referralId: id,
      documentHash: hash,
      evidence: validEvidence,
    });

    assert.equal(result.status, "state_conflict");
    assert.equal(state(db).status, "pending_storage");
  } finally {
    db.close();
  }
});

test("missing registry record cannot finalize", () => {
  const db = fixture();
  try {
    db.prepare(`
      DELETE FROM referral_registry WHERE referral_id = ?
    `).run(id);

    const result = finalizeVerifiedLegacyReferral(db, {
      referralId: id,
      documentHash: hash,
      evidence: validEvidence,
    });

    assert.equal(result.status, "not_found");
  } finally {
    db.close();
  }
});
