import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import Database from "better-sqlite3";

import {
  prepareFabricSubmissionV3,
  findFabricSubmissionV3,
} from "../src/services/fabricSubmissionJournalV3.js";

const require = createRequire(import.meta.url);

const { IdentityContext } = require("fabric-common");
const { msp } = require("fabric-protos");

const REF = "REF-SYNTH-028";
const HASH = "a".repeat(64);
const TIME = "2026-11-18T11:30:00.000Z";

function serializedIdentity({
  mspid = "Org1MSP",
  certificate = "SYNTHETIC_CERTIFICATE_ONLY",
} = {}) {
  return Buffer.from(
    msp.SerializedIdentity.encode({
      mspid,
      id_bytes: Buffer.from(certificate),
    }).finish()
  );
}

function identity(bytes = serializedIdentity()) {
  // Minimal synthetic user implementing the Fabric
  // IdentityContext constructor contract.
  // No signing key, wallet, or network connection.
  const user = {
    getName: () => "synthetic-org1",
    getMspid: () => "Org1MSP",
    getIdentity: () => ({
      serialize: () => Buffer.from(bytes),
    }),
  };

  return new IdentityContext(user, {});
}

function independentTxId(nonce, identityBytes) {
  return createHash("sha256")
    .update(Buffer.concat([
      nonce,
      identityBytes,
    ]))
    .digest("hex");
}

function dbFixture() {
  const db = new Database(":memory:");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      status TEXT NOT NULL
    );

    CREATE TABLE fabric_submission_journal_v3 (
      referral_id TEXT PRIMARY KEY,
      transaction_id TEXT NOT NULL UNIQUE,
      document_hash TEXT NOT NULL,
      submission_timestamp TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status = 'prepared')
    );
  `);

  db.prepare(`
    INSERT INTO referral_registry
    VALUES (?, ?, 'pending_ledger')
  `).run(REF, HASH);

  return db;
}

test("SDK TxID matches independent SHA256 calculation", () => {
  const bytes = serializedIdentity();
  const context = identity(bytes).calculateTransactionId();

  assert.ok(Buffer.isBuffer(context.nonce));
  assert.ok(context.nonce.length > 0);

  assert.match(
    context.transactionId,
    /^[a-f0-9]{64}$/
  );

  assert.equal(
    context.transactionId,
    independentTxId(context.nonce, bytes)
  );
});

test("new SDK identity context produces distinct TxIDs", () => {
  const base = identity();

  const first = base.calculateTransactionId();
  const second = base.calculateTransactionId();

  assert.notDeepEqual(first.nonce, second.nonce);

  assert.notEqual(
    first.transactionId,
    second.transactionId
  );
});

test("earlier transaction context retains original TxID", () => {
  const base = identity();

  const first = base.calculateTransactionId();

  const firstTx = first.transactionId;
  const firstNonce = Buffer.from(first.nonce);

  base.calculateTransactionId();

  assert.equal(first.transactionId, firstTx);
  assert.deepEqual(first.nonce, firstNonce);
});

test("changing nonce changes independently computed TxID", () => {
  const bytes = serializedIdentity();
  const context = identity(bytes).calculateTransactionId();

  const modifiedNonce = Buffer.from(context.nonce);
  modifiedNonce[0] ^= 0xff;

  assert.notEqual(
    independentTxId(modifiedNonce, bytes),
    context.transactionId
  );
});

test("changing creator identity changes computed TxID", () => {
  const bytes = serializedIdentity();
  const context = identity(bytes).calculateTransactionId();

  const alternative = serializedIdentity({
    mspid: "Org2MSP",
  });

  assert.notEqual(
    independentTxId(context.nonce, alternative),
    context.transactionId
  );
});

test("SDK-derived TxID persists in SQLite journal", () => {
  const db = dbFixture();

  try {
    const context = identity().calculateTransactionId();

    const result = prepareFabricSubmissionV3(db, {
      referralId: REF,
      transactionId: context.transactionId,
      documentHash: HASH,
      timestamp: TIME,
    });

    const record = findFabricSubmissionV3(db, REF);

    assert.equal(
      record.transaction_id,
      context.transactionId
    );

    assert.equal(record.status, "prepared");
    assert.equal(result.allowRegistryCommit, false);
    assert.equal(result.allowFabricRetry, false);

    assert.equal(
      db.prepare(`
        SELECT status FROM referral_registry
        WHERE referral_id = ?
      `).get(REF).status,
      "pending_ledger"
    );
  } finally {
    db.close();
  }
});

test("SDK-derived TxID cannot overwrite existing journal", () => {
  const db = dbFixture();

  try {
    const base = identity();
    const first = base.calculateTransactionId();
    const second = base.calculateTransactionId();

    prepareFabricSubmissionV3(db, {
      referralId: REF,
      transactionId: first.transactionId,
      documentHash: HASH,
      timestamp: TIME,
    });

    assert.throws(
      () => prepareFabricSubmissionV3(db, {
        referralId: REF,
        transactionId: second.transactionId,
        documentHash: HASH,
        timestamp: TIME,
      }),
      error =>
        error.code?.startsWith("SQLITE_CONSTRAINT")
    );

    assert.equal(
      findFabricSubmissionV3(db, REF).transaction_id,
      first.transactionId
    );
  } finally {
    db.close();
  }
});
