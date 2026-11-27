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
  coordinateFabricSubmissionCandidateV3,
} from "../src/services/fabricSubmissionCoordinatorCandidateV3.js";

const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-11-19T17:45:00.000Z";

function fixture(referralId, admitted = false) {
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
  `).run(referralId, HASH);

  migrateFabricSubmissionJournalV3(db);
  migrateTxIdOwnershipCandidateV3(db);
  migrateAdmissionCandidateV3(db);

  if (admitted) {
    db.prepare(`
      INSERT INTO fabric_submission_admission_candidate_v3
        (referral_id, document_hash)
      VALUES (?, ?)
    `).run(referralId, HASH);
  }

  return db;
}

function mockContract(counter) {
  return {
    createTransaction() {
      return {
        setEndorsingOrganizations() {},
        getTransactionId() {
          return TX;
        },
        async submit() {
          counter.submitted++;
          return Buffer.from("synthetic");
        },
      };
    },
  };
}

function coordinate(db, referralId, counter) {
  return coordinateFabricSubmissionCandidateV3({
    db,
    contract: mockContract(counter),
    owner: "legacy",
    referralId,
    patientId: "PAT-SYNTH-076",
    receiverId: "Org2MSP",
    documentHash: HASH,
    timestamp: TIME,
    storageConfirmed: true,
  });
}

test(
  "historical unclaimed referral must not submit",
  async () => {
    // Simulates a pre-ownership M14 referral.
    // The real Fabric outcome is intentionally unknown.
    const ref = "REF-HISTORICAL-076";
    const db = fixture(ref);
    const counter = { submitted: 0 };

    try {
      // Desired security property:
      // unknown historical attempts require review.
      // Current candidate has no durable cutover
      // provenance to distinguish this record.
      await assert.rejects(
        coordinate(db, ref, counter),
        /HISTORICAL|NOT_ELIGIBLE|RECONCILIATION/
      );

      assert.equal(counter.submitted, 0);
    } finally {
      db.close();
    }
  }
);

test(
  "fresh unclaimed referral currently has same shape",
  async () => {
    const ref = "REF-FRESH-076";
    const db = fixture(ref, true);
    const counter = { submitted: 0 };

    try {
      const result = await coordinate(
        db, ref, counter
      );

      assert.equal(counter.submitted, 1);
      assert.equal(result.status, "pending_evidence");
    } finally {
      db.close();
    }
  }
);
