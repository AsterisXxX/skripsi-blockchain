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
  migrateSubmissionContextM17,
  persistSubmissionContextM17,
} from "../src/services/fabricSubmissionContextM17.js";

import {
  calculateReferralDocumentHash,
} from "../src/services/versionedReferralIntegrity.js";

import {
  claimUbuntuM17StrictCandidate,
} from "../src/services/m17UbuntuStrictClaimCandidate.js";

import {
  inspectUbuntuM17PreSubmissionEvidence,
} from "../src/services/m17UbuntuPreSubmissionEvidenceCandidate.js";

const REF = "M17PRESUBMIT001";
const PATIENT = "SYNTHETIC001";
const TIME = "2026-12-01T12:00:00.000Z";
const TX = "b".repeat(64);

const payload = {
  version: 1,
  ciphertext: Buffer.from(
    "synthetic-encrypted-fixture"
  ).toString("base64"),
};

payload.documentHash = calculateReferralDocumentHash(
  payload
);

const HASH = payload.documentHash;

function documentBuffer(overrides = {}) {
  return Buffer.from(JSON.stringify({
    referralId: REF,
    storedAt: TIME,
    payload,
    ...overrides,
  }));
}

function fixture(t, withContext = true) {
  const db = new Database(":memory:");
  t.after(() => db.close());

  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      fabric_transaction_id TEXT
    );
  `);

  migrateFabricSubmissionJournalV3(db);
  migrateTxIdOwnershipCandidateV3(db);
  migrateAdmissionCandidateV3(db);
  migrateSubmissionContextM17(db);

  db.prepare(`
    INSERT INTO referral_registry
      (referral_id, document_hash, status)
    VALUES (?, ?, 'pending_ledger')
  `).run(REF, HASH);

  db.prepare(`
    INSERT INTO fabric_submission_admission_candidate_v3
      (referral_id, document_hash)
    VALUES (?, ?)
  `).run(REF, HASH);

  if (withContext) {
    persistSubmissionContextM17(db, {
      referralId: REF,
      documentHash: HASH,
      patientId: PATIENT,
      timestamp: TIME,
    });
  }

  return db;
}

function inspect(db, loader = async () => documentBuffer()) {
  return inspectUbuntuM17PreSubmissionEvidence({
    db,
    referralId: REF,
    loadStoredDocument: loader,
  });
}

test("consistent evidence never authorizes submit", async t => {
  const db = fixture(t);
  let requestedKey;

  const result = await inspect(db, async key => {
    requestedKey = key;
    return documentBuffer();
  });

  assert.equal(
    requestedKey,
    `referrals/${REF}.json`
  );

  assert.equal(
    result.status,
    "requires_independent_authorization"
  );

  assert.equal(result.documentHash, HASH);
  assert.equal(result.allowFabricSubmit, false);
  assert.equal(result.allowFabricRetry, false);
  assert.equal(result.allowRegistryCommit, false);
});

test("missing context blocks storage access", async t => {
  const db = fixture(t, false);
  let reads = 0;

  const result = await inspect(db, async () => {
    reads++;
    return documentBuffer();
  });

  assert.equal(result.status, "rejected");
  assert.equal(reads, 0);
});

test("existing ownership blocks storage access", async t => {
  const db = fixture(t);

  claimUbuntuM17StrictCandidate(db, {
    referralId: REF,
    documentHash: HASH,
    patientId: PATIENT,
    timestamp: TIME,
    transactionId: TX,
    owner: "legacy",
  });

  let reads = 0;

  const result = await inspect(db, async () => {
    reads++;
    return documentBuffer();
  });

  assert.equal(
    result.reason,
    "M17_PRE_SUBMIT_EXISTING_ATTEMPT"
  );
  assert.equal(reads, 0);
});

test("altered ciphertext is rejected", async t => {
  const db = fixture(t);

  const altered = {
    ...payload,
    ciphertext: Buffer.from("altered").toString("base64"),
  };

  const result = await inspect(db, async () =>
    documentBuffer({ payload: altered })
  );

  assert.equal(
    result.reason,
    "M17_PRE_SUBMIT_HASH_MISMATCH"
  );
});

test("wrong stored timestamp is rejected", async t => {
  const db = fixture(t);

  const result = await inspect(db, async () =>
    documentBuffer({
      storedAt: "2026-12-01T13:00:00.000Z",
    })
  );

  assert.equal(
    result.reason,
    "M17_PRE_SUBMIT_STORAGE_MISMATCH"
  );
});

test("missing storage fails closed", async t => {
  const db = fixture(t);

  const result = await inspect(db, async () => {
    throw new Error("SYNTHETIC_OBJECT_NOT_FOUND");
  });

  assert.equal(
    result.reason,
    "M17_PRE_SUBMIT_STORAGE_UNAVAILABLE"
  );
});

test("oversized object fails closed", async t => {
  const db = fixture(t);

  const result = await inspect(
    db,
    async () => Buffer.alloc(1024 * 1024 + 1)
  );

  assert.equal(
    result.reason,
    "M17_PRE_SUBMIT_STORAGE_SIZE_INVALID"
  );
});

test("parsed object is not accepted as storage proof", async t => {
  const db = fixture(t);

  const result = await inspect(db, async () => ({
    referralId: REF,
    storedAt: TIME,
    payload,
  }));

  assert.equal(
    result.reason,
    "M17_PRE_SUBMIT_STORAGE_FORMAT_INVALID"
  );
});

test("ownership acquired during storage read is rejected", async t => {
  const db = fixture(t);

  let storageReads = 0;

  const result = await inspect(db, async key => {
    storageReads++;

    assert.equal(key, `referrals/${REF}.json`);

    // Simulate another actor persisting ownership while
    // asynchronous storage verification is in progress.
    claimUbuntuM17StrictCandidate(db, {
      referralId: REF,
      documentHash: HASH,
      patientId: PATIENT,
      timestamp: TIME,
      transactionId: TX,
      owner: "legacy",
    });

    await Promise.resolve();

    return documentBuffer();
  });

  assert.equal(storageReads, 1);
  assert.equal(result.status, "rejected");
  assert.equal(
    result.reason,
    "M17_PRE_SUBMIT_DURABLE_STATE_CHANGED"
  );
  assert.equal(result.allowFabricSubmit, false);
  assert.equal(result.allowFabricRetry, false);

  const owned = db.prepare(`
    SELECT transaction_id
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id = ?
  `).get(REF);

  assert.equal(owned.transaction_id, TX);

  console.log("POST_IO_OWNERSHIP_RECHECK=PASS");
});

test("registry transition during storage read is rejected", async t => {
  const db = fixture(t);

  const result = await inspect(db, async () => {
    db.prepare(`
      UPDATE referral_registry
      SET status = 'pending_review'
      WHERE referral_id = ?
    `).run(REF);

    await Promise.resolve();

    return documentBuffer();
  });

  assert.equal(result.status, "rejected");
  assert.equal(
    result.reason,
    "M17_PRE_SUBMIT_DURABLE_STATE_CHANGED"
  );
  assert.equal(result.allowFabricSubmit, false);
  assert.equal(result.allowRegistryCommit, false);

  console.log("POST_IO_REGISTRY_RECHECK=PASS");
});
