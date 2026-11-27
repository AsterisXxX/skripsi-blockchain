import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  migrateFabricSubmissionJournalV3,
} from "../src/services/fabricSubmissionJournalMigrationV3.js";

import {
  migrateTxIdOwnershipCandidateV3,
  claimTxIdOwnershipCandidateV3,
} from "../src/services/fabricSubmissionOwnershipTxIdCandidateV3.js";

const REF = "REF-TXID-070";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-11-19T17:00:00.000Z";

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

  db.prepare(`
    INSERT INTO referral_registry
      (referral_id, document_hash, status)
    VALUES (?, ?, 'pending_ledger')
  `).run(REF, HASH);

  migrateFabricSubmissionJournalV3(db);
  migrateTxIdOwnershipCandidateV3(db);
  return db;
}

function claim(db, owner, overrides = {}) {
  return claimTxIdOwnershipCandidateV3(db, {
    referralId: REF,
    documentHash: HASH,
    transactionId: TX,
    timestamp: TIME,
    owner,
    ...overrides,
  });
}

function ownerRow(db) {
  return db.prepare(`
    SELECT owner, transaction_id
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id = ?
  `).get(REF);
}

function journalRow(db) {
  return db.prepare(`
    SELECT transaction_id
    FROM fabric_submission_journal_v3
    WHERE referral_id = ?
  `).get(REF);
}

test("legacy claim persists TxID before mock submit", async () => {
  const db = fixture();
  try {
    let submits = 0;

    claim(db, "legacy");

    const fakeSubmit = async () => {
      assert.equal(ownerRow(db).transaction_id, TX);
      submits++;
    };

    await fakeSubmit();

    assert.equal(submits, 1);
    assert.equal(journalRow(db), undefined);
  } finally {
    db.close();
  }
});

test("journal owner and journal persist same TxID", () => {
  const db = fixture();
  try {
    claim(db, "journal");

    assert.equal(ownerRow(db).transaction_id, TX);
    assert.equal(journalRow(db).transaction_id, TX);
  } finally {
    db.close();
  }
});

test("cross-path ownership cannot be replaced", () => {
  const db = fixture();
  try {
    claim(db, "legacy");

    assert.throws(
      () => claim(db, "journal", {
        transactionId: "c".repeat(64),
      }),
      error => {
        assert.equal(
          error.code,
          "SQLITE_CONSTRAINT_PRIMARYKEY"
        );
        return true;
      }
    );

    assert.equal(ownerRow(db).owner, "legacy");
    assert.equal(ownerRow(db).transaction_id, TX);
  } finally {
    db.close();
  }
});

test("journal failure rolls back ownership and TxID", () => {
  const db = fixture();
  try {
    assert.throws(
      () => claim(db, "journal", {
        timestamp: "2026-11-19T17:00:00.000Z",
        transactionId: TX,
        documentHash: "c".repeat(64),
      }),
      /OWNERSHIP_TXID_REGISTRY_NOT_READY/
    );

    assert.equal(ownerRow(db), undefined);
    assert.equal(journalRow(db), undefined);
  } finally {
    db.close();
  }
});

test("missing TxID fails before any claim", () => {
  const db = fixture();
  try {
    assert.throws(
      () => claim(db, "legacy", {
        transactionId: undefined,
      }),
      /OWNERSHIP_TXID_INVALID_INPUT/
    );

    assert.equal(ownerRow(db), undefined);
  } finally {
    db.close();
  }
});

test("committed referral rejects new claim", () => {
  const db = fixture();
  try {
    db.prepare(`
      UPDATE referral_registry
      SET status = 'committed'
      WHERE referral_id = ?
    `).run(REF);

    assert.throws(
      () => claim(db, "legacy"),
      /OWNERSHIP_TXID_REGISTRY_NOT_READY/
    );

    assert.equal(ownerRow(db), undefined);
  } finally {
    db.close();
  }
});
