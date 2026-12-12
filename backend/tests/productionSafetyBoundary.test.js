import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  isProductionAcceptanceReferralAllowed,
  isReferralAdmissionAllowed,
} from "../src/services/productionAcceptanceGuard.js";

import {
  migrateProductionReferralAttempts,
  isProductionAttemptSchemaReady,
  claimProductionAttempt,
  submitProductionReferral,
  reconcileProductionAttempt,
} from "../src/services/productionReferralSubmission.js";

const HASH = "a".repeat(64);
const TXID = "b".repeat(64);
const NOW = "2026-12-12T00:00:00.000Z";

function fixture() {
  const db = new Database(":memory:");

  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      fabric_transaction_id TEXT,
      updated_at TEXT
    );
  `);

  return db;
}

function seed(db, id = "SAFETY001", status = "pending_ledger") {
  db.prepare(`
    INSERT INTO referral_registry
      (referral_id, document_hash, status, fabric_transaction_id)
    VALUES (?, ?, ?, NULL)
  `).run(id, HASH, status);
}

function claim(db, id = "SAFETY001", txid = TXID) {
  return claimProductionAttempt(db, {
    referralId: id,
    documentHash: HASH,
    patientId: "SYNTHETIC001",
    timestamp: NOW,
    transactionId: txid,
  });
}

test("disabled or unknown admission mode fails closed", () => {
  for (const mode of [undefined, "disabled", "unknown", ""]) {
    assert.equal(
      isReferralAdmissionAllowed("SAFETY001", {
        NEXUSMED_REFERRAL_ADMISSION_MODE: mode,
        NEXUSMED_LEGACY_REFERRAL_WRITE_ENABLED: "true",
        NEXUSMED_PRODUCTION_REFERRAL_SUBMISSION_ENABLED: "true",
      }),
      false
    );
  }
});

test("acceptance only permits exact configured ID", () => {
  const env = {
    NEXUSMED_REFERRAL_ADMISSION_MODE: "acceptance",
    NEXUSMED_ACCEPTANCE_REFERRAL_ID: "SAFETY001",
  };

  assert.equal(isReferralAdmissionAllowed("SAFETY001", env), true);
  assert.equal(isReferralAdmissionAllowed("SAFETY002", env), false);
  assert.equal(isReferralAdmissionAllowed("safety001", env), false);
});

test("missing or malformed acceptance allowlist fails closed", () => {
  for (const allowedId of [
    undefined,
    "",
    "../invalid",
    "A".repeat(81),
  ]) {
    assert.equal(
      isProductionAcceptanceReferralAllowed("SAFETY001", {
        NEXUSMED_ACCEPTANCE_REFERRAL_ID: allowedId,
      }),
      false
    );
  }
});

test("production mode requires both write gates", () => {
  for (const legacy of ["false", "true"]) {
    for (const submission of ["false", "true"]) {
      const allowed = isReferralAdmissionAllowed("SAFETY001", {
        NEXUSMED_REFERRAL_ADMISSION_MODE: "production",
        NEXUSMED_LEGACY_REFERRAL_WRITE_ENABLED: legacy,
        NEXUSMED_PRODUCTION_REFERRAL_SUBMISSION_ENABLED: submission,
      });

      assert.equal(
        allowed,
        legacy === "true" && submission === "true"
      );
    }
  }

  assert.equal(
    isReferralAdmissionAllowed("../invalid", {
      NEXUSMED_REFERRAL_ADMISSION_MODE: "production",
      NEXUSMED_LEGACY_REFERRAL_WRITE_ENABLED: "true",
      NEXUSMED_PRODUCTION_REFERRAL_SUBMISSION_ENABLED: "true",
    }),
    false
  );
});

test("attempt schema is fail-closed until migrated", () => {
  const db = fixture();
  try {
    assert.equal(isProductionAttemptSchemaReady(db), false);
    migrateProductionReferralAttempts(db);
    assert.equal(isProductionAttemptSchemaReady(db), true);
    migrateProductionReferralAttempts(db);
    assert.equal(isProductionAttemptSchemaReady(db), true);
  } finally {
    db.close();
  }
});

test("attempt claim requires pending ledger state", () => {
  const db = fixture();
  try {
    migrateProductionReferralAttempts(db);
    seed(db, "SAFETY001", "pending_storage");

    assert.throws(() => claim(db), /REGISTRY_NOT_READY/);

    const count = db.prepare(
      "SELECT count(*) AS n FROM production_referral_attempts"
    ).get().n;

    assert.equal(count, 0);
  } finally {
    db.close();
  }
});

test("immutable attempt blocks duplicate claim and mutation", () => {
  const db = fixture();
  try {
    migrateProductionReferralAttempts(db);
    seed(db);
    assert.equal(claim(db).transactionId, TXID);

    assert.throws(() => claim(db));

    assert.throws(() => db.exec(`
      UPDATE production_referral_attempts
      SET patient_id = 'OTHER'
      WHERE referral_id = 'SAFETY001'
    `));

    assert.throws(() => db.exec(`
      DELETE FROM production_referral_attempts
      WHERE referral_id = 'SAFETY001'
    `));

    assert.equal(
      db.prepare(
        "SELECT count(*) AS n FROM production_referral_attempts"
      ).get().n,
      1
    );
  } finally {
    db.close();
  }
});

test("failed Fabric submit is not automatically retried", async () => {
  const db = fixture();
  try {
    migrateProductionReferralAttempts(db);
    seed(db);

    let submitCount = 0;
    let disconnectCount = 0;

    const tx = {
      getTransactionId: () => TXID,
      setEndorsingOrganizations: () => {},
      submit: async () => {
        submitCount++;
        throw new Error("SYNTHETIC_FABRIC_FAILURE");
      },
    };

    const gatewayFactory = async () => ({
      getNetwork: async () => ({
        getContract: () => ({
          createTransaction: () => tx,
        }),
      }),
      disconnect: async () => { disconnectCount++; },
    });

    const args = {
      db,
      gatewayFactory,
      minioClient: null,
      bucket: "synthetic-only",
      referralId: "SAFETY001",
      patientId: "SYNTHETIC001",
      documentHash: HASH,
      timestamp: NOW,
    };

    const first = await submitProductionReferral(args);

    assert.equal(first.status, "pending_evidence");
    assert.equal(first.allowFabricRetry, false);
    assert.equal(first.allowRegistryCommit, false);
    assert.equal(submitCount, 1);

    const second = await submitProductionReferral(args);

    assert.equal(second.status, "pending_evidence");
    assert.equal(submitCount, 1);
    assert.equal(disconnectCount, 2);

    const row = db.prepare(`
      SELECT transaction_id
      FROM production_referral_attempts
      WHERE referral_id = ?
    `).get("SAFETY001");

    assert.equal(row.transaction_id, TXID);

    assert.equal(
      db.prepare(`
        SELECT status FROM referral_registry WHERE referral_id = ?
      `).get("SAFETY001").status,
      "pending_ledger"
    );
  } finally {
    db.close();
  }
});

test("reconciliation without an attempt stays pending", async () => {
  const db = fixture();
  try {
    migrateProductionReferralAttempts(db);
    seed(db);

    let gatewayCalled = false;

    const result = await reconcileProductionAttempt({
      db,
      referralId: "SAFETY001",
      gatewayFactory: async () => {
        gatewayCalled = true;
        throw new Error("NETWORK_MUST_NOT_BE_USED");
      },
      minioClient: null,
      bucket: "synthetic-only",
    });

    assert.equal(result.status, "pending_evidence");
    assert.equal(result.reason, "ATTEMPT_MISSING");
    assert.equal(result.allowRegistryCommit, false);
    assert.equal(gatewayCalled, false);
  } finally {
    db.close();
  }
});

test("unavailable storage prevents Fabric reconciliation", async () => {
  const db = fixture();
  try {
    migrateProductionReferralAttempts(db);
    seed(db);
    claim(db);

    let gatewayCalled = false;

    const result = await reconcileProductionAttempt({
      db,
      referralId: "SAFETY001",
      gatewayFactory: async () => {
        gatewayCalled = true;
        throw new Error("SHOULD_NOT_CONNECT");
      },
      minioClient: {
        getObject: async () => {
          throw new Error("SYNTHETIC_STORAGE_FAILURE");
        },
      },
      bucket: "synthetic-only",
    });

    assert.equal(result.status, "pending_evidence");
    assert.equal(result.reason, "STORAGE_UNCONFIRMED");
    assert.equal(result.allowFabricRetry, false);
    assert.equal(result.allowRegistryCommit, false);
    assert.equal(gatewayCalled, false);
  } finally {
    db.close();
  }
});
