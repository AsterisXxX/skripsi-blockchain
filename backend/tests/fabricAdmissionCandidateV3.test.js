import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  migrateFabricSubmissionJournalV3,
} from "../src/services/fabricSubmissionJournalMigrationV3.js";

import {
  migrateTxIdOwnershipCandidateV3,
} from "../src/services/fabricSubmissionOwnershipTxIdCandidateV3.js";

import {
  migrateAdmissionCandidateV3,
  createAdmittedIntentCandidateV3,
  claimAdmittedSubmissionCandidateV3,
} from "../src/services/fabricAdmissionCandidateV3.js";

const REF = "REF-ADMISSION-077";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-11-19T18:00:00.000Z";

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

  migrateFabricSubmissionJournalV3(db);
  migrateTxIdOwnershipCandidateV3(db);
  migrateAdmissionCandidateV3(db);
  return db;
}

function markStorage(db) {
  db.prepare(`
    UPDATE referral_registry
    SET status = 'pending_ledger'
    WHERE referral_id = ?
      AND status = 'pending_storage'
  `).run(REF);
}

function claim(db, owner = "legacy") {
  return claimAdmittedSubmissionCandidateV3(db, {
    referralId: REF,
    documentHash: HASH,
    owner,
    transactionId: TX,
    timestamp: TIME,
  });
}

function counts(db) {
  return {
    registry: db.prepare(
      "SELECT COUNT(*) n FROM referral_registry"
    ).get().n,
    admission: db.prepare(
      "SELECT COUNT(*) n FROM fabric_submission_admission_candidate_v3"
    ).get().n,
    ownership: db.prepare(
      "SELECT COUNT(*) n FROM fabric_submission_ownership_txid_candidate_v3"
    ).get().n,
    journal: db.prepare(
      "SELECT COUNT(*) n FROM fabric_submission_journal_v3"
    ).get().n,
  };
}

test("historical pending_ledger cannot acquire claim", () => {
  const db = fixture();
  try {
    db.prepare(`
      INSERT INTO referral_registry
        (referral_id, document_hash, status)
      VALUES (?, ?, 'pending_ledger')
    `).run(REF, HASH);

    assert.throws(
      () => claim(db),
      /ADMISSION_MISSING_REQUIRES_RECONCILIATION/
    );

    assert.equal(counts(db).ownership, 0);
  } finally {
    db.close();
  }
});

test("fresh admitted referral may acquire claim", () => {
  const db = fixture();
  try {
    createAdmittedIntentCandidateV3(db, {
      referralId: REF,
      documentHash: HASH,
    });

    markStorage(db);

    const result = claim(db);
    assert.equal(result.status, "claimed");

    assert.deepEqual(counts(db), {
      registry: 1,
      admission: 1,
      ownership: 1,
      journal: 0,
    });
  } finally {
    db.close();
  }
});

test("fresh journal ownership binds same TxID", () => {
  const db = fixture();
  try {
    createAdmittedIntentCandidateV3(db, {
      referralId: REF,
      documentHash: HASH,
    });

    markStorage(db);
    claim(db, "journal");

    const row = db.prepare(`
      SELECT o.transaction_id owner_tx,
             j.transaction_id journal_tx
      FROM fabric_submission_ownership_txid_candidate_v3 o
      JOIN fabric_submission_journal_v3 j
        ON j.referral_id = o.referral_id
      WHERE o.referral_id = ?
    `).get(REF);

    assert.equal(row.owner_tx, TX);
    assert.equal(row.journal_tx, TX);
  } finally {
    db.close();
  }
});

test("admission and registry roll back together", () => {
  const db = fixture();
  try {
    db.exec(`
      CREATE TRIGGER fail_admission_077
      BEFORE INSERT
      ON fabric_submission_admission_candidate_v3
      BEGIN
        SELECT RAISE(
          ABORT,
          'SYNTHETIC_ADMISSION_FAILURE'
        );
      END;
    `);

    assert.throws(
      () => createAdmittedIntentCandidateV3(db, {
        referralId: REF,
        documentHash: HASH,
      }),
      /SYNTHETIC_ADMISSION_FAILURE/
    );

    assert.equal(counts(db).registry, 0);
    assert.equal(counts(db).admission, 0);
  } finally {
    db.close();
  }
});

test("admission does not allow duplicate ownership", () => {
  const db = fixture();
  try {
    createAdmittedIntentCandidateV3(db, {
      referralId: REF,
      documentHash: HASH,
    });
    markStorage(db);
    claim(db);

    assert.throws(
      () => claim(db),
      error => error.code?.startsWith(
        "SQLITE_CONSTRAINT"
      ) === true
    );

    assert.equal(counts(db).ownership, 1);
  } finally {
    db.close();
  }
});

test("migration does not backfill historical record", () => {
  const db = new Database(":memory:");
  try {
    db.pragma("foreign_keys = ON");
    db.exec(`
      CREATE TABLE referral_registry (
        referral_id TEXT PRIMARY KEY,
        document_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        fabric_transaction_id TEXT
      );
      INSERT INTO referral_registry
      VALUES ('REF-OLD-077', '${HASH}',
              'pending_ledger', NULL);
    `);

    migrateAdmissionCandidateV3(db);

    const row = db.prepare(`
      SELECT referral_id
      FROM fabric_submission_admission_candidate_v3
      WHERE referral_id = 'REF-OLD-077'
    `).get();

    assert.equal(row, undefined);
  } finally {
    db.close();
  }
});
