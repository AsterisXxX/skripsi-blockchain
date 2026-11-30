import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  inspectReferralReconciliationEligibilityM17,
} from "../src/services/referralReconciliationEligibilityM17.js";

const REF = "B03_REF_001";
const HASH = "a".repeat(64);
const TXID = "b".repeat(64);
const TIMESTAMP = "2026-11-30T10:00:00.000Z";

function fixture({
  registryStatus = "pending_ledger",
  admissionHash = HASH,
  ownershipHash = HASH,
  owner = "legacy",
  txId = TXID,
  contextHash = HASH,
  patientId = "PAT_SYNTH_001",
  committedTxId = null,
  includeContextTable = true,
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

  if (includeContextTable) {
    db.exec(`
      CREATE TABLE fabric_submission_context_m17 (
        referral_id TEXT PRIMARY KEY,
        document_hash TEXT NOT NULL,
        patient_id TEXT NOT NULL,
        submitted_timestamp TEXT NOT NULL
      );
    `);
  }

  db.prepare(`
    INSERT INTO referral_registry VALUES (?, ?, ?, ?)
  `).run(REF, HASH, registryStatus, committedTxId);

  if (admissionHash !== null) {
    db.prepare(`
      INSERT INTO fabric_submission_admission_candidate_v3
      VALUES (?, ?)
    `).run(REF, admissionHash);
  }

  if (ownershipHash !== null) {
    db.prepare(`
      INSERT INTO fabric_submission_ownership_txid_candidate_v3
      VALUES (?, ?, ?, ?)
    `).run(REF, ownershipHash, txId, owner);
  }

  if (includeContextTable && contextHash !== null) {
    db.prepare(`
      INSERT INTO fabric_submission_context_m17
      VALUES (?, ?, ?, ?)
    `).run(REF, contextHash, patientId, TIMESTAMP);
  }

  return db;
}

function runCase(options, assertion) {
  const db = fixture(options);

  try {
    const before = db.serialize();
    const result =
      inspectReferralReconciliationEligibilityM17(db, REF);

    assert.equal(result.allowFabricRetry, false);
    assert.equal(result.allowRegistryCommit, false);
    assert.deepEqual(db.serialize(), before);

    assertion(result);
  } finally {
    db.close();
  }
}

test("B03-A valid durable evidence is eligible for inspection", () => {
  runCase({}, result => {
    assert.equal(result.eligible, true);
    assert.equal(result.status, "eligible_for_inspection");
    assert.equal(result.transactionId, TXID);
    assert.equal(result.documentHash, HASH);
    assert.equal(result.owner, "legacy");
  });
});

test("B03-A admission mismatch is blocked", () => {
  runCase({ admissionHash: "c".repeat(64) }, result => {
    assert.equal(result.eligible, false);
  });
});

test("B03-A ownership mismatch is blocked", () => {
  runCase({ ownershipHash: "c".repeat(64) }, result => {
    assert.equal(result.eligible, false);
  });
});

test("B03-A missing TxID ownership is blocked", () => {
  runCase({ ownershipHash: null }, result => {
    assert.equal(result.eligible, false);
  });
});

test("B03-A already committed referral is blocked", () => {
  runCase({
    registryStatus: "committed",
    committedTxId: TXID,
  }, result => {
    assert.equal(result.eligible, false);
  });
});

test("B03-A submission context mismatch is blocked", () => {
  runCase({ contextHash: "c".repeat(64) }, result => {
    assert.equal(result.eligible, false);
    assert.equal(
      result.reason,
      "SUBMISSION_CONTEXT_MISMATCH"
    );
  });
});

test("B03-A missing context is blocked", () => {
  runCase({ contextHash: null }, result => {
    assert.equal(result.eligible, false);
  });
});

test("B03-A missing context schema fails closed", () => {
  runCase({ includeContextTable: false }, result => {
    assert.equal(result.eligible, false);
    assert.equal(
      result.reason,
      "SUBMISSION_CONTEXT_UNAVAILABLE"
    );
  });
});

test("B03-A invalid owner is blocked", () => {
  runCase({ owner: "untrusted" }, result => {
    assert.equal(result.eligible, false);
  });
});

test("B03-A invalid input fails closed", () => {
  assert.equal(
    inspectReferralReconciliationEligibilityM17(
      null, REF
    ).eligible,
    false,
  );

  const db = fixture();

  try {
    assert.equal(
      inspectReferralReconciliationEligibilityM17(
        db, "../bad"
      ).eligible,
      false,
    );
  } finally {
    db.close();
  }
});

test("B03-A eligibility never alters durable state", () => {
  const db = fixture();

  try {
    const before = db.serialize();

    for (let i = 0; i < 3; i++) {
      const result =
        inspectReferralReconciliationEligibilityM17(db, REF);

      assert.equal(result.eligible, true);
    }

    assert.deepEqual(db.serialize(), before);
  } finally {
    db.close();
  }
});
