import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  createReferralIntent,
} from "../src/services/referralRegistryService.js";

import {
  migrateAdmissionCandidateV3,
} from "../src/services/fabricAdmissionCandidateV3.js";

import {
  createAdmittedRegistryIntentCandidateV3,
} from "../src/services/fabricRegistryAdmissionIntegrationCandidateV3.js";

import {
  installRegistryEventAdmissionCandidateV3,
} from "../src/services/fabricRegistryEventAdmissionCandidateV3.js";

const REF = "REF-EVENT-081";
const OLD = "REF-OLD-081";
const HASH = "a".repeat(64);

const input = {
  referralId: REF,
  senderInstitutionId: "org1",
  receiverInstitutionId: "org2",
  targetDepartmentId: "poli_umum_org2",
  documentHash: HASH,
};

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
      UNIQUE (institution_id, id)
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
      FOREIGN KEY (
        receiver_institution_id,
        target_department_id
      ) REFERENCES departments(institution_id, id)
    );

    INSERT INTO institutions VALUES
      ('org1', 'approved', 1, 0),
      ('org2', 'approved', 0, 1),
      ('blocked', 'suspended', 0, 0);

    INSERT INTO departments VALUES
      ('poli_umum_org2', 'org2', 'active');
  `);

  migrateAdmissionCandidateV3(db);

  return db;
}

function count(db, table) {
  const allowed = [
    "referral_registry",
    "fabric_submission_admission_candidate_v3",
  ];

  assert.ok(allowed.includes(table));

  return db.prepare(
    `SELECT COUNT(*) AS n FROM ${table}`
  ).get().n;
}

function admission(db, referralId) {
  return db.prepare(`
    SELECT document_hash
    FROM fabric_submission_admission_candidate_v3
    WHERE referral_id = ?
  `).get(referralId);
}

test("registry INSERT creates admission atomically", () => {
  const db = fixture();

  try {
    installRegistryEventAdmissionCandidateV3(db);
    createReferralIntent(db, input);

    assert.equal(
      admission(db, REF).document_hash,
      HASH
    );

    assert.equal(
      count(db, "referral_registry"),
      1
    );
    assert.equal(
      count(
        db,
        "fabric_submission_admission_candidate_v3"
      ),
      1
    );
  } finally {
    db.close();
  }
});

test("migration does not backfill historical records", () => {
  const db = fixture();

  try {
    createReferralIntent(db, {
      ...input,
      referralId: OLD,
    });

    installRegistryEventAdmissionCandidateV3(db);

    assert.equal(admission(db, OLD), undefined);
    assert.equal(
      count(db, "referral_registry"),
      1
    );
  } finally {
    db.close();
  }
});

test("invalid sender creates neither record", () => {
  const db = fixture();

  try {
    installRegistryEventAdmissionCandidateV3(db);

    assert.throws(
      () => createReferralIntent(db, {
        ...input,
        senderInstitutionId: "blocked",
      }),
      /SENDER_NOT_AUTHORIZED/
    );

    assert.equal(
      count(db, "referral_registry"),
      0
    );
    assert.equal(
      count(
        db,
        "fabric_submission_admission_candidate_v3"
      ),
      0
    );
  } finally {
    db.close();
  }
});

test("outer transaction rollback removes both", () => {
  const db = fixture();

  try {
    installRegistryEventAdmissionCandidateV3(db);

    assert.throws(
      () => db.transaction(() => {
        createReferralIntent(db, input);
        throw new Error("SYNTHETIC_OUTER_ROLLBACK");
      }).immediate(),
      /SYNTHETIC_OUTER_ROLLBACK/
    );

    assert.equal(
      count(db, "referral_registry"),
      0
    );
    assert.equal(
      count(
        db,
        "fabric_submission_admission_candidate_v3"
      ),
      0
    );
  } finally {
    db.close();
  }
});

test("manual admission wrapper is incompatible", () => {
  const db = fixture();

  try {
    installRegistryEventAdmissionCandidateV3(db);

    assert.throws(
      () => createAdmittedRegistryIntentCandidateV3(
        db, input
      ),
      error => error.code?.startsWith(
        "SQLITE_CONSTRAINT"
      ) === true
    );

    // The outer transaction must roll back the
    // registry insert and trigger-generated admission.
    assert.equal(
      count(db, "referral_registry"),
      0
    );
    assert.equal(
      count(
        db,
        "fabric_submission_admission_candidate_v3"
      ),
      0
    );
  } finally {
    db.close();
  }
});

test("raw SQL writer remains a trust-boundary risk", () => {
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
    `).run(OLD, HASH);

    installRegistryEventAdmissionCandidateV3(db);

    // Current schema still permits manual admission.
    // This test documents that unresolved limitation.
    db.prepare(`
      INSERT INTO fabric_submission_admission_candidate_v3
        (referral_id, document_hash)
      VALUES (?, ?)
    `).run(OLD, HASH);

    assert.equal(
      admission(db, OLD).document_hash,
      HASH
    );
  } finally {
    db.close();
  }
});
