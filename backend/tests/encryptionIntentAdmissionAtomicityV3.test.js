import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  createAdmittedRegistryIntentCandidateV3,
} from "../src/services/fabricRegistryAdmissionIntegrationCandidateV3.js";

import {
  migrateAdmissionCandidateV3,
} from "../src/services/fabricAdmissionCandidateV3.js";

const HASH = "a".repeat(64);
const MAC = "b".repeat(64);

function setup() {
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
      id TEXT PRIMARY KEY,
      institution_id TEXT NOT NULL,
      status TEXT NOT NULL,
      UNIQUE (institution_id, id)
    );

    CREATE TABLE institution_public_keys (
      key_id TEXT PRIMARY KEY,
      institution_id TEXT NOT NULL,
      status TEXT NOT NULL,
      retired_at TEXT
    );

    CREATE TABLE encryption_intents (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      referral_id TEXT NOT NULL UNIQUE,
      patient_id TEXT NOT NULL,
      receiver_institution_id TEXT NOT NULL,
      target_department_id TEXT NOT NULL,
      receiver_key_id TEXT NOT NULL,
      context_mac TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      state TEXT NOT NULL
        CHECK (state IN ('issued', 'claimed'))
    );

    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      sender_institution_id TEXT NOT NULL,
      receiver_institution_id TEXT NOT NULL,
      target_department_id TEXT NOT NULL,
      document_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      fabric_transaction_id TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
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

    INSERT INTO institution_public_keys VALUES
      ('key-v1', 'org2', 'active', NULL);

    INSERT INTO encryption_intents VALUES
      (
        'intent-001',
        'session-001',
        'REF-SYNTH-001',
        'PAT-SYNTH-001',
        'org2',
        'poli_umum_org2',
        'key-v1',
        '${MAC}',
        300000,
        'issued'
      );
  `);

  migrateAdmissionCandidateV3(db);
  return db;
}

/**
 * Proof-of-concept transaction boundary.
 *
 * The real referral registry function is used unchanged.
 *
 * WARNING:
 * contextMac is a synthetic placeholder; this test
 * does not implement an authenticated commitment.
 *
 * The mock session and key snapshot are not proof
 * of authorization or cryptographic key ownership.
 */
function claimAndReserve(db, changes = {}) {
  const input = {
    intentId: "intent-001",
    sessionId: "session-001",
    referralId: "REF-SYNTH-001",
    patientId: "PAT-SYNTH-001",
    contextMac: MAC,
    nowMs: 100000,
    ...changes,
  };

  return db.transaction(() => {
    const intent = db.prepare(`
      SELECT *
      FROM encryption_intents
      WHERE id = ?
    `).get(input.intentId);

    if (!intent || intent.state !== "issued") {
      throw new Error("INTENT_UNAVAILABLE");
    }

    if (intent.session_id !== input.sessionId) {
      throw new Error("INTENT_SESSION_MISMATCH");
    }

    if (
      intent.referral_id !== input.referralId ||
      intent.patient_id !== input.patientId
    ) {
      throw new Error("INTENT_CONTEXT_MISMATCH");
    }

    if (
      typeof input.contextMac !== "string" ||
      intent.context_mac !== input.contextMac
    ) {
      throw new Error("INTENT_COMMITMENT_MISMATCH");
    }

    if (
      !Number.isSafeInteger(input.nowMs) ||
      input.nowMs >= intent.expires_at_ms
    ) {
      throw new Error("INTENT_EXPIRED");
    }

    const activeKey = db.prepare(`
      SELECT key_id
      FROM institution_public_keys
      WHERE institution_id = ?
        AND status = 'active'
        AND retired_at IS NULL
    `).get(intent.receiver_institution_id);

    if (
      !activeKey ||
      activeKey.key_id !== intent.receiver_key_id
    ) {
      throw new Error("INTENT_KEY_CHANGED");
    }

    const claimed = db.prepare(`
      UPDATE encryption_intents
      SET state = 'claimed'
      WHERE id = ?
        AND state = 'issued'
    `).run(intent.id);

    if (claimed.changes !== 1) {
      throw new Error("INTENT_CLAIM_FAILED");
    }

    // Real NexusMed registry service is invoked INSIDE
    // the same outer SQLite transaction.
    const referral = createAdmittedRegistryIntentCandidateV3(db, {
      referralId: input.referralId,
      senderInstitutionId: "org1",
      receiverInstitutionId:
        intent.receiver_institution_id,
      targetDepartmentId:
        intent.target_department_id,
      documentHash: HASH,
    });

    return {
      intentId: intent.id,
      referral,
    };
  }).immediate();
}

function snapshot(db) {
  return {
    intentState: db.prepare(`
      SELECT state FROM encryption_intents
      WHERE id = 'intent-001'
    `).get()?.state,
    referrals: db.prepare(`
      SELECT COUNT(*) AS total FROM referral_registry
    `).get().total,
  };
}

function expectFailure(db, changes, pattern) {
  const before = snapshot(db);

  assert.throws(
    () => claimAndReserve(db, changes),
    pattern
  );

  assert.deepEqual(snapshot(db), before);
}

test("intent and real registry commit atomically", () => {
  const db = setup();
  try {
    const result = claimAndReserve(db);

    assert.equal(result.referral.status, "pending_storage");
    assert.deepEqual(snapshot(db), {
      intentState: "claimed",
      referrals: 1,
    });

    const record = db.prepare(`
      SELECT * FROM referral_registry
      WHERE referral_id = ?
    `).get("REF-SYNTH-001");

    assert.equal(
      record.target_department_id,
      "poli_umum_org2"
    );
    assert.equal(record.document_hash, HASH);
  } finally {
    db.close();
  }
});

test("claimed intent cannot be replayed", () => {
  const db = setup();
  try {
    claimAndReserve(db);

    expectFailure(db, {}, /INTENT_UNAVAILABLE/);
  } finally {
    db.close();
  }
});

test("wrong session causes no mutation", () => {
  const db = setup();
  try {
    expectFailure(
      db,
      { sessionId: "wrong-session" },
      /INTENT_SESSION_MISMATCH/
    );
  } finally {
    db.close();
  }
});

test("changed patient causes no mutation", () => {
  const db = setup();
  try {
    expectFailure(
      db,
      { patientId: "PAT-OTHER" },
      /INTENT_CONTEXT_MISMATCH/
    );
  } finally {
    db.close();
  }
});

test("changed referral ID causes no mutation", () => {
  const db = setup();
  try {
    expectFailure(
      db,
      { referralId: "REF-OTHER" },
      /INTENT_CONTEXT_MISMATCH/
    );
  } finally {
    db.close();
  }
});

test("wrong commitment causes no mutation", () => {
  const db = setup();
  try {
    expectFailure(
      db,
      { contextMac: "c".repeat(64) },
      /INTENT_COMMITMENT_MISMATCH/
    );
  } finally {
    db.close();
  }
});

test("expired intent causes no mutation", () => {
  const db = setup();
  try {
    expectFailure(
      db,
      { nowMs: 300000 },
      /INTENT_EXPIRED/
    );
  } finally {
    db.close();
  }
});

test("retired receiver key causes no mutation", () => {
  const db = setup();
  try {
    db.prepare(`
      UPDATE institution_public_keys
      SET status = 'retired',
          retired_at = '2026-11-18'
      WHERE key_id = 'key-v1'
    `).run();

    expectFailure(db, {}, /INTENT_KEY_CHANGED/);
  } finally {
    db.close();
  }
});

test("registry duplicate rolls back intent claim", () => {
  const db = setup();
  try {
    db.prepare(`
      INSERT INTO referral_registry (
        referral_id,
        sender_institution_id,
        receiver_institution_id,
        target_department_id,
        document_hash,
        status
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      "REF-SYNTH-001",
      "org1",
      "org2",
      "poli_umum_org2",
      HASH,
      "committed"
    );

    expectFailure(
      db,
      {},
      error =>
        typeof error.code === "string" &&
        error.code.startsWith("SQLITE_CONSTRAINT")
    );

    const existing = db.prepare(`
      SELECT status FROM referral_registry
      WHERE referral_id = 'REF-SYNTH-001'
    `).get();

    assert.equal(existing.status, "committed");
  } finally {
    db.close();
  }
});

test("invalid department rolls back intent claim", () => {
  const db = setup();
  try {
    db.prepare(`
      UPDATE departments
      SET status = 'disabled'
      WHERE id = 'poli_umum_org2'
    `).run();

    expectFailure(
      db,
      {},
      /INVALID_RECEIVER_DEPARTMENT/
    );
  } finally {
    db.close();
  }
});

test("sender suspension rolls back intent claim", () => {
  const db = setup();
  try {
    db.prepare(`
      UPDATE institutions
      SET status = 'suspended'
      WHERE id = 'org1'
    `).run();

    expectFailure(
      db,
      {},
      /SENDER_NOT_AUTHORIZED/
    );
  } finally {
    db.close();
  }
});


function admissionCount083A(db) {
  return db.prepare(`
    SELECT COUNT(*) AS n
    FROM fabric_submission_admission_candidate_v3
  `).get().n;
}

function tripleSnapshot083A(db) {
  return {
    ...snapshot(db),
    admissions: admissionCount083A(db),
  };
}

test("83A: intent registry admission commit together", () => {
  const db = setup();

  try {
    const result = claimAndReserve(db);

    assert.equal(result.referral.status, "pending_storage");
    assert.equal(result.referral.admitted, true);

    assert.deepEqual(tripleSnapshot083A(db), {
      intentState: "claimed",
      referrals: 1,
      admissions: 1,
    });

    const row = db.prepare(`
      SELECT
        r.document_hash AS registry_hash,
        a.document_hash AS admission_hash
      FROM referral_registry r
      JOIN fabric_submission_admission_candidate_v3 a
        ON a.referral_id = r.referral_id
      WHERE r.referral_id = ?
    `).get("REF-SYNTH-001");

    assert.equal(row.registry_hash, HASH);
    assert.equal(row.admission_hash, HASH);
  } finally {
    db.close();
  }
});

test("83A: admission INSERT failure rolls back all three", () => {
  const db = setup();

  try {
    db.exec(`
      CREATE TRIGGER fault_admission_083a
      BEFORE INSERT
      ON fabric_submission_admission_candidate_v3
      BEGIN
        SELECT RAISE(
          ABORT,
          'SYNTHETIC_ADMISSION_083A_FAILURE'
        );
      END;
    `);

    assert.throws(
      () => claimAndReserve(db),
      /SYNTHETIC_ADMISSION_083A_FAILURE/
    );

    assert.deepEqual(tripleSnapshot083A(db), {
      intentState: "issued",
      referrals: 0,
      admissions: 0,
    });
  } finally {
    db.close();
  }
});

test("83A: outer rollback removes all three changes", () => {
  const db = setup();

  try {
    assert.throws(
      () => db.transaction(() => {
        claimAndReserve(db);
        throw new Error("SYNTHETIC_OUTER_083A_ROLLBACK");
      }).immediate(),
      /SYNTHETIC_OUTER_083A_ROLLBACK/
    );

    assert.deepEqual(tripleSnapshot083A(db), {
      intentState: "issued",
      referrals: 0,
      admissions: 0,
    });
  } finally {
    db.close();
  }
});

test("83A: intent replay cannot add second admission", () => {
  const db = setup();

  try {
    claimAndReserve(db);
    const before = tripleSnapshot083A(db);

    assert.throws(
      () => claimAndReserve(db),
      /INTENT_UNAVAILABLE/
    );

    assert.deepEqual(tripleSnapshot083A(db), before);
    assert.equal(before.admissions, 1);
  } finally {
    db.close();
  }
});
