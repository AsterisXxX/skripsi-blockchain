import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  migrateAdmissionCandidateV3,
} from "../src/services/fabricAdmissionCandidateV3.js";

const REF = "REF-HISTORICAL-080";
const HASH = "a".repeat(64);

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

  migrateAdmissionCandidateV3(db);
  return db;
}

function directAdmissionInsert(db) {
  db.prepare(`
    INSERT INTO fabric_submission_admission_candidate_v3
      (referral_id, document_hash)
    VALUES (?, ?)
  `).run(REF, HASH);
}

test(
  "historical admission must reject direct SQL enrollment",
  () => {
    const db = fixture();

    try {
      // Desired invariant, expected RED against the
      // current candidate schema.
      assert.throws(
        () => directAdmissionInsert(db),
        /ADMISSION_RETROACTIVE_FORBIDDEN/
      );
    } finally {
      db.close();
    }
  }
);

test(
  "admission remains immutable after direct insertion",
  () => {
    const db = fixture();

    try {
      directAdmissionInsert(db);

      assert.throws(
        () => db.prepare(`
          UPDATE fabric_submission_admission_candidate_v3
          SET document_hash = ?
          WHERE referral_id = ?
        `).run("b".repeat(64), REF),
        /Admission immutable/
      );

      assert.throws(
        () => db.prepare(`
          DELETE FROM fabric_submission_admission_candidate_v3
          WHERE referral_id = ?
        `).run(REF),
        /Admission undeletable/
      );
    } finally {
      db.close();
    }
  }
);
