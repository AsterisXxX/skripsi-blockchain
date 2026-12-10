import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  runLegacyRecoveryCore,
} from "../src/services/legacyRecoveryCore.js";

const id = "RECOVERY_FAILURE_001";
const hash = "a".repeat(64);
const txid = "b".repeat(64);

function fixture() {
  const db = new Database(":memory:");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      document_hash TEXT NOT NULL,
      fabric_transaction_id TEXT,
      updated_at TEXT
    );
  `);

  db.prepare(`
    INSERT INTO referral_registry
      (referral_id, status, document_hash)
    VALUES (?, 'pending_ledger', ?)
  `).run(id, hash);

  return db;
}

function read(db) {
  return db.prepare(`
    SELECT status, fabric_transaction_id, document_hash
    FROM referral_registry
    WHERE referral_id = ?
  `).get(id);
}

function evidence(overrides = {}) {
  return {
    referralId: id,
    documentHash: hash,
    transactionId: txid,
    blockNumber: 34,
    scannedBlocks: 35,
    channel: "referralchannel",
    chaincode: "rujukan",
    functionName: "CreateReferral",
    validationCode: 0,
    matchCount: 1,
    ...overrides,
  };
}

test("Fabric timeout fails closed without registry write", async () => {
  const db = fixture();

  try {
    const result = await runLegacyRecoveryCore({
      db,
      referralId: id,
      discoverTx: async () => {
        throw new Error("FABRIC_TIMEOUT");
      },
    });

    assert.equal(result.status, "manual_review");
    assert.equal(result.allowResubmit, false);
    assert.equal(read(db).status, "pending_ledger");
    assert.equal(read(db).fabric_transaction_id, null);
  } finally {
    db.close();
  }
});

test("null evidence fails closed", async () => {
  const db = fixture();

  try {
    const result = await runLegacyRecoveryCore({
      db,
      referralId: id,
      discoverTx: async () => null,
    });

    assert.equal(result.status, "manual_review");
    assert.equal(result.allowResubmit, false);
    assert.equal(read(db).status, "pending_ledger");
  } finally {
    db.close();
  }
});

test("ambiguous ledger evidence fails closed", async () => {
  const db = fixture();

  try {
    const result = await runLegacyRecoveryCore({
      db,
      referralId: id,
      discoverTx: async () => evidence({
        matchCount: 2,
      }),
    });

    assert.equal(result.status, "manual_review");
    assert.equal(read(db).fabric_transaction_id, null);
  } finally {
    db.close();
  }
});

test("registry state race prevents finalization", async () => {
  const db = fixture();

  try {
    const result = await runLegacyRecoveryCore({
      db,
      referralId: id,
      discoverTx: async () => {
        db.prepare(`
          UPDATE referral_registry
          SET status = 'pending_storage'
          WHERE referral_id = ?
        `).run(id);

        return evidence();
      },
    });

    assert.equal(result.status, "state_conflict");
    assert.equal(read(db).status, "pending_storage");
    assert.equal(read(db).fabric_transaction_id, null);
  } finally {
    db.close();
  }
});

test("registry hash race prevents finalization", async () => {
  const db = fixture();

  try {
    const result = await runLegacyRecoveryCore({
      db,
      referralId: id,
      discoverTx: async () => {
        db.prepare(`
          UPDATE referral_registry
          SET document_hash = ?
          WHERE referral_id = ?
        `).run("c".repeat(64), id);

        return evidence();
      },
    });

    assert.equal(result.status, "state_conflict");
    assert.equal(read(db).status, "pending_ledger");
    assert.equal(read(db).document_hash, "c".repeat(64));
    assert.equal(read(db).fabric_transaction_id, null);
  } finally {
    db.close();
  }
});

test("matching evidence commits only once", async () => {
  const db = fixture();
  let discoveryCalls = 0;

  try {
    const discoverTx = async () => {
      discoveryCalls++;
      return evidence();
    };

    const first = await runLegacyRecoveryCore({
      db, referralId: id, discoverTx,
    });

    const second = await runLegacyRecoveryCore({
      db, referralId: id, discoverTx,
    });

    assert.equal(first.status, "committed");
    assert.equal(second.status, "not_pending");
    assert.equal(discoveryCalls, 1);
    assert.equal(read(db).fabric_transaction_id, txid);
  } finally {
    db.close();
  }
});
