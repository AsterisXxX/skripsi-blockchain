import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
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

import {
  registerDepartment,
} from "../src/services/departmentManagementService.js";

import {
  assignDepartmentMembership,
  revokeDepartmentMembership,
} from "../src/services/departmentMembershipService.js";

import {
  createAdmittedRegistryIntentCandidateV3,
} from "../src/services/fabricRegistryAdmissionIntegrationCandidateV3.js";

import {
  findAvailableReferralDepartments,
} from "../src/repositories/referralDepartmentRepository.js";

const ADMIN = randomUUID();
const RECEIVER = randomUUID();
const HASH = "a".repeat(64);

function createFixture() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");

  // Extract the actual auth schema DDL without
  // importing database.js or opening its SQLite path.
  const source = readFileSync(
    new URL("../src/config/database.js", import.meta.url),
    "utf8"
  );

  const matches = [
    ...source.matchAll(/db\.exec\(`([\s\S]*?)`\);/g),
  ];

  assert.equal(
    matches.length,
    1,
    "Unexpected database initialization structure"
  );

  db.exec(matches[0][1]);

  migrateReferralBaseSchema(db);
  migrateFabricSubmissionJournalV3(db);
  migrateTxIdOwnershipCandidateV3(db);
  migrateAdmissionCandidateV3(db);
  migrateSubmissionContextM17(db);

  db.prepare(`
    INSERT INTO institutions
      (id, name, status, can_send, can_receive)
    VALUES
      ('org1', 'Synthetic FKTP', 'approved', 1, 0),
      ('org2', 'Synthetic FKRTL', 'approved', 0, 1)
  `).run();

  db.prepare(`
    INSERT INTO users
      (id, username, password_hash, institution_id)
    VALUES (?, 'synthetic-admin', 'not-a-real-hash', 'org1')
  `).run(ADMIN);

  db.prepare(`
    INSERT INTO users
      (id, username, password_hash, institution_id)
    VALUES (?, 'synthetic-receiver', 'not-a-real-hash', 'org2')
  `).run(RECEIVER);

  db.prepare(`
    INSERT INTO role_assignments
      (id, user_id, role)
    VALUES (?, ?, 'consortium_admin')
  `).run(randomUUID(), ADMIN);

  db.prepare(`
    INSERT INTO role_assignments
      (id, user_id, role)
    VALUES (?, ?, 'referral_receiver')
  `).run(randomUUID(), RECEIVER);

  return db;
}

test("actual auth DDL supports M15-M17 schema", () => {
  const db = createFixture();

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

test("department and membership services work", () => {
  const db = createFixture();

  try {
    const department = registerDepartment(db, {
      id: "poli_umum_org2",
      name: "Poli Umum",
      institutionId: "org2",
      actorUserId: ADMIN,
    });

    assert.equal(department.status, "success");

    const available =
      findAvailableReferralDepartments(db);

    assert.equal(available.length, 1);
    assert.equal(available[0].id, "poli_umum_org2");

    const assigned = assignDepartmentMembership(db, {
      userId: RECEIVER,
      departmentId: "poli_umum_org2",
      actorUserId: ADMIN,
    });

    assert.equal(assigned.membership.active, true);

    const revoked = revokeDepartmentMembership(db, {
      assignmentId: assigned.membership.id,
      actorUserId: ADMIN,
    });

    assert.equal(revoked.membership.active, false);

    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally {
    db.close();
  }
});

test("admitted referral works with real auth DDL", () => {
  const db = createFixture();

  try {
    registerDepartment(db, {
      id: "poli_umum_org2",
      name: "Poli Umum",
      institutionId: "org2",
      actorUserId: ADMIN,
    });

    const result =
      createAdmittedRegistryIntentCandidateV3(db, {
        referralId: "SYNTHSTG15001",
        senderInstitutionId: "org1",
        receiverInstitutionId: "org2",
        targetDepartmentId: "poli_umum_org2",
        documentHash: HASH,
      });

    assert.equal(result.admitted, true);

    const registry = db.prepare(`
      SELECT status FROM referral_registry
      WHERE referral_id = ?
    `).get("SYNTHSTG15001");

    assert.equal(registry.status, "pending_storage");

    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally {
    db.close();
  }
});
