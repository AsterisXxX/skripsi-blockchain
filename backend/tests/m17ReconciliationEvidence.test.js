import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  inspectReconciliationEvidenceM17,
} from "../src/services/fabricReconciliationEvidenceM17.js";

import {
  calculateReferralDocumentHash,
} from "../src/services/versionedReferralIntegrity.js";

const ID = "M17TEST001";
const PATIENT = "SYNTHETIC001";
const TIME = "2026-11-26T02:00:00.000Z";
const TX = "b".repeat(64);

const payload = {
  version: 1,
  ciphertext: Buffer.from("synthetic").toString("base64"),
};

payload.documentHash =
  calculateReferralDocumentHash(payload);

const HASH = payload.documentHash;

const document = {
  referralId: ID,
  payload,
  storedAt: TIME,
};

const ledger = {
  referralId: ID,
  patientId: PATIENT,
  senderHospitalId: "Org1MSP",
  receiverHospitalId: "Org2MSP",
  recordHash: HASH,
  timestamp: TIME,
  status: "Aktif",
};

function dbFixture() {
  const db = new Database(":memory:");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT,
      status TEXT,
      fabric_transaction_id TEXT
    );

    CREATE TABLE fabric_submission_admission_candidate_v3 (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT
    );

    CREATE TABLE fabric_submission_ownership_txid_candidate_v3 (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT,
      transaction_id TEXT,
      owner TEXT
    );

    CREATE TABLE fabric_submission_context_m17 (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT,
      patient_id TEXT,
      submitted_timestamp TEXT
    );
  `);

  db.prepare(`
    INSERT INTO referral_registry
    VALUES (?, ?, 'pending_ledger', NULL)
  `).run(ID, HASH);

  db.prepare(`
    INSERT INTO fabric_submission_admission_candidate_v3
    VALUES (?, ?)
  `).run(ID, HASH);

  db.prepare(`
    INSERT INTO fabric_submission_ownership_txid_candidate_v3
    VALUES (?, ?, ?, 'legacy')
  `).run(ID, HASH, TX);

  db.prepare(`
    INSERT INTO fabric_submission_context_m17
    VALUES (?, ?, ?, ?)
  `).run(ID, HASH, PATIENT, TIME);

  return db;
}

async function run(overrides = {}, mutate = () => {}) {
  const db = dbFixture();

  try {
    mutate(db);

    const options = {
      db,
      referralId: ID,
      loadStoredDocument: async () =>
        Buffer.from(JSON.stringify(document)),
      replayFinality: async () => ({
        status: "verified",
      }),
      readLedger: async () => ({ ...ledger }),
      ...overrides,
    };

    return await inspectReconciliationEvidenceM17(options);
  } finally {
    db.close();
  }
}

test("C8 matching evidence remains commit-disabled", async () => {
  const result = await run();

  assert.equal(result.status, "evidence_verified");
  assert.equal(result.allowRegistryCommit, false);
  assert.equal(result.allowFabricRetry, false);
  assert.equal(result.transactionId, TX);
});

test("C8 missing submission context fails closed", async () => {
  const result = await run({}, db => {
    db.exec("DELETE FROM fabric_submission_context_m17");
  });

  assert.equal(result.status, "pending_evidence");
});

test("C8 wrong patient context fails closed", async () => {
  const result = await run({}, db => {
    db.exec(`
      UPDATE fabric_submission_context_m17
      SET patient_id = 'OTHER'
    `);
  });

  assert.equal(result.status, "pending_evidence");
});

test("C8 mismatched stored timestamp fails closed", async () => {
  const result = await run({
    loadStoredDocument: async () => ({
      ...document,
      storedAt: "2026-11-25T02:00:00.000Z",
    }),
  });

  assert.equal(result.status, "pending_evidence");
});

test("C8 altered payload fails integrity check", async () => {
  const result = await run({
    loadStoredDocument: async () => ({
      ...document,
      payload: {
        ...payload,
        ciphertext: Buffer.from("tampered").toString("base64"),
      },
    }),
  });

  assert.equal(result.status, "pending_evidence");
});

test("C8 inconclusive replay fails closed", async () => {
  const result = await run({
    replayFinality: async () => ({
      status: "inconclusive",
    }),
  });

  assert.equal(result.status, "pending_evidence");
});

test("C8 rejected replay fails closed", async () => {
  const result = await run({
    replayFinality: async () => ({
      status: "rejected",
    }),
  });

  assert.equal(result.status, "pending_evidence");
});

test("C8 ledger hash mismatch fails closed", async () => {
  const result = await run({
    readLedger: async () => ({
      ...ledger,
      recordHash: "c".repeat(64),
    }),
  });

  assert.equal(result.status, "pending_evidence");
});

test("C8 ledger patient mismatch fails closed", async () => {
  const result = await run({
    readLedger: async () => ({
      ...ledger,
      patientId: "OTHER",
    }),
  });

  assert.equal(result.status, "pending_evidence");
});

test("C8 missing ownership fails closed", async () => {
  const result = await run({}, db => {
    db.exec(`
      DELETE FROM fabric_submission_ownership_txid_candidate_v3
    `);
  });

  assert.equal(result.status, "pending_evidence");
});

test("C8 never changes registry state", async () => {
  const db = dbFixture();

  try {
    const result =
      await inspectReconciliationEvidenceM17({
        db,
        referralId: ID,
        loadStoredDocument: async () => document,
        replayFinality: async () => ({
          status: "verified",
        }),
        readLedger: async () => ledger,
      });

    assert.equal(result.status, "evidence_verified");

    const row = db.prepare(`
      SELECT status, fabric_transaction_id
      FROM referral_registry
      WHERE referral_id = ?
    `).get(ID);

    assert.equal(row.status, "pending_ledger");
    assert.equal(row.fabric_transaction_id, null);
  } finally {
    db.close();
  }
});
