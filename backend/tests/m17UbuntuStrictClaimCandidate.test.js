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
} from "../src/services/fabricAdmissionCandidateV3.js";

import {
  migrateSubmissionContextM17,
  persistSubmissionContextM17,
} from "../src/services/fabricSubmissionContextM17.js";

import {
  claimUbuntuM17StrictCandidate,
} from "../src/services/m17UbuntuStrictClaimCandidate.js";

const REF = "M17UBUNTUSTRICT001";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-12-01T12:00:00.000Z";

function fixture(t, { withContext = true } = {}) {
  const db = new Database(":memory:");

  t.after(() => db.close());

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
  migrateSubmissionContextM17(db);

  db.prepare(`
    INSERT INTO referral_registry
      (referral_id, document_hash, status)
    VALUES (?, ?, 'pending_ledger')
  `).run(REF, HASH);

  db.prepare(`
    INSERT INTO fabric_submission_admission_candidate_v3
      (referral_id, document_hash)
    VALUES (?, ?)
  `).run(REF, HASH);

  if (withContext) {
    persistSubmissionContextM17(db, {
      referralId: REF,
      documentHash: HASH,
      patientId: "SYNTHETIC001",
      timestamp: TIME,
    });
  }

  return db;
}

function input(overrides = {}) {
  return {
    referralId: REF,
    documentHash: HASH,
    patientId: "SYNTHETIC001",
    timestamp: TIME,
    transactionId: TX,
    owner: "legacy",
    ...overrides,
  };
}

function ownershipCount(db) {
  return db.prepare(`
    SELECT COUNT(*) AS total
    FROM fabric_submission_ownership_txid_candidate_v3
  `).get().total;
}

test("valid context persists exactly one claim", t => {
  const db = fixture(t);

  const result = claimUbuntuM17StrictCandidate(
    db,
    input(),
  );

  assert.equal(result.status, "claimed");
  assert.equal(result.contextVerified, true);
  assert.equal(result.transactionId, TX);
  assert.equal(result.allowFabricSubmit, false);
  assert.equal(result.allowFabricRetry, false);
  assert.equal(result.allowRegistryCommit, false);
  assert.equal(ownershipCount(db), 1);
});

test("missing context blocks ownership", t => {
  const db = fixture(t, { withContext: false });

  assert.throws(
    () => claimUbuntuM17StrictCandidate(db, input()),
    /M17_STRICT_CONTEXT_MISMATCH/,
  );

  assert.equal(ownershipCount(db), 0);
});

test("wrong patient blocks ownership", t => {
  const db = fixture(t);

  assert.throws(
    () => claimUbuntuM17StrictCandidate(
      db,
      input({ patientId: "OTHER" }),
    ),
    /M17_STRICT_CONTEXT_MISMATCH/,
  );

  assert.equal(ownershipCount(db), 0);
});

test("wrong timestamp blocks ownership", t => {
  const db = fixture(t);

  assert.throws(
    () => claimUbuntuM17StrictCandidate(
      db,
      input({
        timestamp: "2026-12-01T13:00:00.000Z",
      }),
    ),
    /M17_STRICT_CONTEXT_MISMATCH/,
  );

  assert.equal(ownershipCount(db), 0);
});

test("wrong document hash blocks ownership", t => {
  const db = fixture(t);

  assert.throws(
    () => claimUbuntuM17StrictCandidate(
      db,
      input({ documentHash: "c".repeat(64) }),
    ),
    /M17_STRICT_CONTEXT_MISMATCH/,
  );

  assert.equal(ownershipCount(db), 0);
});

test("duplicate referral cannot replace TxID", t => {
  const db = fixture(t);

  claimUbuntuM17StrictCandidate(db, input());

  assert.throws(() =>
    claimUbuntuM17StrictCandidate(
      db,
      input({ transactionId: "c".repeat(64) }),
    ),
  );

  assert.equal(ownershipCount(db), 1);

  const row = db.prepare(`
    SELECT transaction_id
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id = ?
  `).get(REF);

  assert.equal(row.transaction_id, TX);
});

test("invalid TxID fails without ownership", t => {
  const db = fixture(t);

  assert.throws(
    () => claimUbuntuM17StrictCandidate(
      db,
      input({ transactionId: "INVALID" }),
    ),
    /M17_STRICT_CLAIM_INVALID_INPUT/,
  );

  assert.equal(ownershipCount(db), 0);
});
