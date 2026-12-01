import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  migrateReferralBaseSchema,
} from "../src/services/referralBaseSchemaMigration.js";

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
  assertFabricSchemaIntegrityCandidateV3,
} from "../src/services/fabricSchemaIntegrityGuardCandidateV3.js";

test("M17 base schema integrates with M15-M17 migrations", () => {
  const db = new Database(":memory:");

  try {
    db.pragma("foreign_keys = ON");

    db.exec(`
      CREATE TABLE institutions (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        can_send INTEGER NOT NULL,
        can_receive INTEGER NOT NULL
      );

      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        institution_id TEXT,
        status TEXT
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

    assert.equal(
      assertFabricSchemaIntegrityCandidateV3(db),
      true
    );

    const required = [
      "departments",
      "user_department_assignments",
      "referral_registry",
      "fabric_submission_journal_v3",
      "fabric_submission_ownership_txid_candidate_v3",
      "fabric_submission_admission_candidate_v3",
      "fabric_submission_context_m17",
    ];

    for (const name of required) {
      assert.ok(
        db.prepare(`
          SELECT name FROM sqlite_master
          WHERE type = 'table' AND name = ?
        `).get(name),
        `Missing table: ${name}`
      );
    }

    assert.deepEqual(
      db.pragma("foreign_key_check"),
      []
    );

    assert.equal(
      db.pragma("integrity_check", { simple: true }),
      "ok"
    );

    assert.throws(
      () => migrateReferralBaseSchema(db),
      /BASE_SCHEMA_ALREADY_EXISTS/
    );
  } finally {
    db.close();
  }
});
