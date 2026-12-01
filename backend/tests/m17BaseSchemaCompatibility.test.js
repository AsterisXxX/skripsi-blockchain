import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  migrateReferralBaseSchema,
} from "../src/services/referralBaseSchemaMigration.js";

import {
  createReferralIntent,
  markStorageCompleted,
} from "../src/services/referralRegistryService.js";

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
} from "../src/services/fabricSubmissionContextM17.js";

import {
  createAdmittedRegistryIntentCandidateV3,
} from "../src/services/fabricRegistryAdmissionIntegrationCandidateV3.js";

import {
  assertFabricSchemaIntegrityCandidateV3,
} from "../src/services/fabricSchemaIntegrityGuardCandidateV3.js";

const HASH = "a".repeat(64);

function fixture() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE institutions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      status TEXT NOT NULL,
      can_send INTEGER NOT NULL,
      can_receive INTEGER NOT NULL
    );

    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      institution_id TEXT,
      status TEXT NOT NULL
    );

    CREATE TABLE role_assignments (
      user_id TEXT,
      role TEXT,
      revoked_at TEXT
    );

    CREATE TABLE audit_logs (
      id TEXT PRIMARY KEY
    );
  `);

  migrateReferralBaseSchema(db);
  migrateFabricSubmissionJournalV3(db);
  migrateTxIdOwnershipCandidateV3(db);
  migrateAdmissionCandidateV3(db);
  migrateSubmissionContextM17(db);

  db.exec(`
    INSERT INTO institutions VALUES
      ('org1', 'Puskesmas Synthetic', 'approved', 1, 0),
      ('org2', 'Hospital Synthetic', 'approved', 0, 1);

    INSERT INTO departments
      (id, institution_id, name, status)
    VALUES
      ('poli_umum_org2', 'org2', 'Poli Umum', 'active');
  `);

  return db;
}

const input = id => ({
  referralId: id,
  senderInstitutionId: "org1",
  receiverInstitutionId: "org2",
  targetDepartmentId: "poli_umum_org2",
  documentHash: HASH,
});

test("real registry service supports staging schema", () => {
  const db = fixture();

  try {
    const result = createReferralIntent(
      db,
      input("SYNTHREG001")
    );

    assert.equal(result.status, "pending_storage");

    markStorageCompleted(db, "SYNTHREG001");

    const row = db.prepare(`
      SELECT status, document_hash
      FROM referral_registry
      WHERE referral_id = ?
    `).get("SYNTHREG001");

    assert.equal(row.status, "pending_ledger");
    assert.equal(row.document_hash, HASH);
  } finally {
    db.close();
  }
});

test("M15 admission works with real registry", () => {
  const db = fixture();

  try {
    const result =
      createAdmittedRegistryIntentCandidateV3(
        db,
        input("SYNTHADM001")
      );

    assert.equal(result.admitted, true);

    const admission = db.prepare(`
      SELECT document_hash
      FROM fabric_submission_admission_candidate_v3
      WHERE referral_id = ?
    `).get("SYNTHADM001");

    assert.equal(admission.document_hash, HASH);
  } finally {
    db.close();
  }
});

test("invalid destination cannot create referral", () => {
  const db = fixture();

  try {
    assert.throws(() =>
      createReferralIntent(db, {
        ...input("SYNTHBAD001"),
        targetDepartmentId: "unknown_department",
      })
    );

    const row = db.prepare(`
      SELECT referral_id FROM referral_registry
      WHERE referral_id = ?
    `).get("SYNTHBAD001");

    assert.equal(row, undefined);
  } finally {
    db.close();
  }
});

test("schema integrity remains valid", () => {
  const db = fixture();

  try {
    assert.equal(
      assertFabricSchemaIntegrityCandidateV3(db),
      true
    );

    assert.deepEqual(db.pragma("foreign_key_check"), []);

    assert.equal(
      db.pragma("integrity_check", { simple: true }),
      "ok"
    );
  } finally {
    db.close();
  }
});
