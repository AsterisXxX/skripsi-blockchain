import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  createAdmittedRegistryIntentCandidateV3,
} from "../src/services/fabricRegistryAdmissionIntegrationCandidateV3.js";

import {
  migrateAdmissionCandidateV3,
  claimAdmittedSubmissionCandidateV3,
} from "../src/services/fabricAdmissionCandidateV3.js";

import {
  migrateFabricSubmissionJournalV3,
} from "../src/services/fabricSubmissionJournalMigrationV3.js";

import {
  migrateTxIdOwnershipCandidateV3,
} from "../src/services/fabricSubmissionOwnershipTxIdCandidateV3.js";

import {
  markStorageCompleted,
} from "../src/services/referralRegistryService.js";

const REF = "REF-REAL-079A";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-11-19T18:20:00.000Z";

const valid = {
  referralId: REF,
  senderInstitutionId: "org1",
  receiverInstitutionId: "org2",
  targetDepartmentId: "poli_umum_org2",
  documentHash: HASH,
};

function fixture() {
  const db = new Database(":memory:");

  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");

  // Isolated synthetic schema matching the real
  // registry's relevant constraints and columns.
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
      UNIQUE (institution_id, id)
    );

    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY
        CHECK (
          length(referral_id) BETWEEN 1 AND 80
          AND referral_id NOT GLOB '*[^A-Za-z0-9_-]*'
        ),
      sender_institution_id TEXT NOT NULL
        REFERENCES institutions(id),
      receiver_institution_id TEXT NOT NULL
        REFERENCES institutions(id),
      target_department_id TEXT NOT NULL,
      document_hash TEXT NOT NULL
        CHECK (
          length(document_hash) = 64
          AND document_hash NOT GLOB '*[^0-9a-f]*'
        ),
      status TEXT NOT NULL DEFAULT 'pending_storage'
        CHECK (
          status IN (
            'pending_storage',
            'pending_ledger',
            'committed',
            'failed'
          )
        ),
      fabric_transaction_id TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (
        receiver_institution_id,
        target_department_id
      ) REFERENCES departments(institution_id, id),
      CHECK (
        sender_institution_id != receiver_institution_id
      ),
      CHECK (
        status != 'committed'
        OR fabric_transaction_id IS NOT NULL
      )
    );

    CREATE TRIGGER trg_registry_079_identity
    BEFORE UPDATE OF
      referral_id,
      sender_institution_id,
      receiver_institution_id,
      target_department_id,
      document_hash
    ON referral_registry
    BEGIN
      SELECT RAISE(ABORT, 'Registry immutable');
    END;

    INSERT INTO institutions VALUES
      ('org1', 'approved', 1, 0),
      ('org2', 'approved', 0, 1),
      ('blocked', 'suspended', 0, 0);

    INSERT INTO departments VALUES
      ('poli_umum_org2', 'org2', 'active'),
      ('poli_closed', 'org2', 'inactive');
  `);

  migrateFabricSubmissionJournalV3(db);
  migrateTxIdOwnershipCandidateV3(db);
  migrateAdmissionCandidateV3(db);

  return db;
}

function count(db, table) {
  const permitted = new Set([
    "referral_registry",
    "fabric_submission_admission_candidate_v3",
    "fabric_submission_ownership_txid_candidate_v3",
  ]);

  assert.ok(permitted.has(table));

  return db.prepare(
    `SELECT COUNT(*) AS n FROM ${table}`
  ).get().n;
}

function state(db) {
  return {
    registry: count(db, "referral_registry"),
    admission: count(
      db,
      "fabric_submission_admission_candidate_v3"
    ),
    ownership: count(
      db,
      "fabric_submission_ownership_txid_candidate_v3"
    ),
  };
}

test("real registry creates atomic admitted intent", () => {
  const db = fixture();

  try {
    const result =
      createAdmittedRegistryIntentCandidateV3(
        db, valid
      );

    assert.equal(result.status, "pending_storage");
    assert.equal(result.admitted, true);

    assert.deepEqual(state(db), {
      registry: 1,
      admission: 1,
      ownership: 0,
    });

    const row = db.prepare(`
      SELECT r.document_hash registry_hash,
             a.document_hash admission_hash
      FROM referral_registry r
      JOIN fabric_submission_admission_candidate_v3 a
        ON a.referral_id = r.referral_id
      WHERE r.referral_id = ?
    `).get(REF);

    assert.equal(row.registry_hash, HASH);
    assert.equal(row.admission_hash, HASH);
  } finally {
    db.close();
  }
});

test("real sender authorization remains enforced", () => {
  const db = fixture();

  try {
    assert.throws(
      () => createAdmittedRegistryIntentCandidateV3(
        db,
        {
          ...valid,
          senderInstitutionId: "blocked",
        }
      ),
      /SENDER_NOT_AUTHORIZED/
    );

    assert.deepEqual(state(db), {
      registry: 0,
      admission: 0,
      ownership: 0,
    });
  } finally {
    db.close();
  }
});

test("real destination validation remains enforced", () => {
  const db = fixture();

  try {
    assert.throws(
      () => createAdmittedRegistryIntentCandidateV3(
        db,
        {
          ...valid,
          targetDepartmentId: "poli_closed",
        }
      ),
      /INVALID_RECEIVER_DEPARTMENT/
    );

    assert.deepEqual(state(db), {
      registry: 0,
      admission: 0,
      ownership: 0,
    });
  } finally {
    db.close();
  }
});

test("admission failure rolls back real registry insert", () => {
  const db = fixture();

  try {
    db.exec(`
      CREATE TRIGGER fault_admission_079a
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
      () => createAdmittedRegistryIntentCandidateV3(
        db, valid
      ),
      /SYNTHETIC_ADMISSION_FAILURE/
    );

    assert.deepEqual(state(db), {
      registry: 0,
      admission: 0,
      ownership: 0,
    });
  } finally {
    db.close();
  }
});

test("historical registry cannot be enrolled retroactively", () => {
  const db = fixture();

  try {
    db.prepare(`
      INSERT INTO referral_registry (
        referral_id,
        sender_institution_id,
        receiver_institution_id,
        target_department_id,
        document_hash,
        status
      )
      VALUES (?, 'org1', 'org2',
              'poli_umum_org2', ?, 'pending_ledger')
    `).run(REF, HASH);

    assert.throws(
      () => createAdmittedRegistryIntentCandidateV3(
        db, valid
      ),
      error => error.code?.startsWith(
        "SQLITE_CONSTRAINT"
      ) === true
    );

    assert.deepEqual(state(db), {
      registry: 1,
      admission: 0,
      ownership: 0,
    });

    assert.throws(
      () => claimAdmittedSubmissionCandidateV3(
        db,
        {
          referralId: REF,
          documentHash: HASH,
          owner: "legacy",
          transactionId: TX,
          timestamp: TIME,
        }
      ),
      /ADMISSION_MISSING_REQUIRES_RECONCILIATION/
    );
  } finally {
    db.close();
  }
});

test("admitted real registry works after storage transition", () => {
  const db = fixture();

  try {
    createAdmittedRegistryIntentCandidateV3(
      db, valid
    );

    const input = {
      referralId: REF,
      documentHash: HASH,
      owner: "legacy",
      transactionId: TX,
      timestamp: TIME,
    };

    assert.throws(
      () => claimAdmittedSubmissionCandidateV3(
        db, input
      ),
      /ADMISSION_MISSING_REQUIRES_RECONCILIATION/
    );

    markStorageCompleted(db, REF);

    const result =
      claimAdmittedSubmissionCandidateV3(
        db, input
      );

    assert.equal(result.status, "claimed");

    assert.deepEqual(state(db), {
      registry: 1,
      admission: 1,
      ownership: 1,
    });
  } finally {
    db.close();
  }
});
