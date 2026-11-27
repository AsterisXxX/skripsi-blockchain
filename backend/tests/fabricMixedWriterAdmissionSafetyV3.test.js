import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  createReferralIntent,
  markStorageCompleted,
} from "../src/services/referralRegistryService.js";

import {
  migrateAdmissionCandidateV3,
  claimAdmittedSubmissionCandidateV3,
} from "../src/services/fabricAdmissionCandidateV3.js";

import {
  createAdmittedRegistryIntentCandidateV3,
} from "../src/services/fabricRegistryAdmissionIntegrationCandidateV3.js";

import {
  installRegistryEventAdmissionCandidateV3,
} from "../src/services/fabricRegistryEventAdmissionCandidateV3.js";

import {
  migrateTxIdOwnershipCandidateV3,
} from "../src/services/fabricSubmissionOwnershipTxIdCandidateV3.js";

import {
  migrateFabricSubmissionJournalV3,
} from "../src/services/fabricSubmissionJournalMigrationV3.js";

const HASH = "a".repeat(64);
const TX = "b".repeat(64);

function input(referralId) {
  return {
    referralId,
    senderInstitutionId: "org1",
    receiverInstitutionId: "org2",
    targetDepartmentId: "poli_umum_org2",
    documentHash: HASH,
  };
}

function fixture() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE institutions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      can_send INTEGER NOT NULL,
      can_receive INTEGER NOT NULL
    );

    CREATE TABLE departments (
      id TEXT NOT NULL,
      institution_id TEXT NOT NULL,
      status TEXT NOT NULL,
      UNIQUE(institution_id, id)
    );

    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      sender_institution_id TEXT NOT NULL
        REFERENCES institutions(id),
      receiver_institution_id TEXT NOT NULL
        REFERENCES institutions(id),
      target_department_id TEXT NOT NULL,
      document_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      fabric_transaction_id TEXT,
      created_at TEXT NOT NULL
        DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL
        DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (
        receiver_institution_id,
        target_department_id
      ) REFERENCES departments(institution_id, id)
    );

    INSERT INTO institutions VALUES
      ('org1', 'approved', 1, 0),
      ('org2', 'approved', 0, 1);

    INSERT INTO departments VALUES
      ('poli_umum_org2', 'org2', 'active');
  `);

  migrateAdmissionCandidateV3(db);
  migrateFabricSubmissionJournalV3(db);
  migrateTxIdOwnershipCandidateV3(db);

  return db;
}

function admission(db, referralId) {
  return db.prepare(`
    SELECT document_hash
    FROM fabric_submission_admission_candidate_v3
    WHERE referral_id = ?
  `).get(referralId);
}

function claim(db, referralId) {
  return claimAdmittedSubmissionCandidateV3(db, {
    referralId,
    documentHash: HASH,
    owner: "legacy",
    transactionId: TX,
    timestamp: "2026-11-19T18:40:00.000Z",
  });
}

test("wrapper mode: legacy writer gets no admission", () => {
  const db = fixture();
  const id = "REF-LEGACY-082";

  try {
    createReferralIntent(db, input(id));
    markStorageCompleted(db, id);

    assert.equal(admission(db, id), undefined);

    assert.throws(
      () => claim(db, id),
      /ADMISSION_MISSING_REQUIRES_RECONCILIATION/
    );
  } finally {
    db.close();
  }
});

test("wrapper mode: explicitly admitted writer succeeds", () => {
  const db = fixture();
  const id = "REF-NEW-082";

  try {
    createAdmittedRegistryIntentCandidateV3(
      db,
      input(id)
    );

    assert.equal(admission(db, id).document_hash, HASH);

    markStorageCompleted(db, id);

    assert.equal(
      claim(db, id).status,
      "claimed"
    );
  } finally {
    db.close();
  }
});

test("trigger mode: legacy writer is auto-admitted", () => {
  const db = fixture();
  const id = "REF-TRIGGER-082";

  try {
    installRegistryEventAdmissionCandidateV3(db);

    // This is the OLD registry API.
    createReferralIntent(db, input(id));

    // The trigger automatically admits this writer,
    // even though it did not use the new wrapper.
    assert.equal(admission(db, id).document_hash, HASH);

    markStorageCompleted(db, id);

    assert.equal(
      claim(db, id).status,
      "claimed"
    );

    // PASS documents a design risk.
    // It does not establish production security.
  } finally {
    db.close();
  }
});

test("trigger installation does not backfill old rows", () => {
  const db = fixture();
  const id = "REF-OLD-082";

  try {
    createReferralIntent(db, input(id));
    markStorageCompleted(db, id);

    installRegistryEventAdmissionCandidateV3(db);

    assert.equal(admission(db, id), undefined);

    assert.throws(
      () => claim(db, id),
      /ADMISSION_MISSING_REQUIRES_RECONCILIATION/
    );
  } finally {
    db.close();
  }
});
