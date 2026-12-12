import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { Readable } from "node:stream";
import Database from "better-sqlite3";

import {
  migrateProductionReferralAttempts,
  claimProductionAttempt,
  reconcileProductionAttempt,
} from "../src/services/productionReferralSubmission.js";

const require = createRequire(import.meta.url);
const { protos: peer } = require("fabric-protos");

const ID = "PRODRECON001";
const PATIENT = "SYNTHETIC001";
const TXID = "b".repeat(64);
const NOW = "2026-12-12T00:00:00.000Z";

const ciphertext = Buffer.from("synthetic-encrypted-data");
const HASH = createHash("sha256").update(ciphertext).digest("hex");

const payload = {
  version: 1,
  ciphertext: ciphertext.toString("base64"),
  documentHash: HASH,
};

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

  migrateProductionReferralAttempts(db);

  db.prepare(`
    INSERT INTO referral_registry
      (referral_id, document_hash, status, fabric_transaction_id)
    VALUES (?, ?, 'pending_ledger', NULL)
  `).run(ID, HASH);

  claimProductionAttempt(db, {
    referralId: ID,
    documentHash: HASH,
    patientId: PATIENT,
    timestamp: NOW,
    transactionId: TXID,
  });

  return db;
}

function fabricEvent(block, valid = true) {
  const args = [
    "CreateReferral",
    ID,
    PATIENT,
    "Org2MSP",
    HASH,
    NOW,
  ].map(value => Buffer.from(value));

  const invocation = peer.ChaincodeInvocationSpec.encode({
    chaincode_spec: {
      type: 1,
      chaincode_id: { name: "rujukan" },
      input: { args },
    },
  }).finish();

  const proposal = peer.ChaincodeProposalPayload.encode({
    input: invocation,
  }).finish();

  return {
    transactionId: TXID,
    status: valid ? "VALID" : "MVCC_READ_CONFLICT",
    isValid: valid,
    transactionData: {
      actions: [{
        payload: {
          chaincode_proposal_payload: proposal,
        },
      }],
    },
    getBlockEvent: () => block,
  };
}

function mocks({ valid = true, ledgerOverride = {} } = {}) {
  const state = {
    disconnects: 0,
    submissions: 0,
    storageReads: 0,
  };

  const ledger = {
    referralId: ID,
    patientId: PATIENT,
    senderHospitalId: "Org1MSP",
    receiverHospitalId: "Org2MSP",
    recordHash: HASH,
    timestamp: NOW,
    status: "Aktif",
    ...ledgerOverride,
  };

  const network = {
    async addBlockListener(listener) {
      queueMicrotask(() => {
        const block = {
          blockNumber: 17,
          getTransactionEvents: () => [fabricEvent(block, valid)],
        };
        void listener(block);
      });
    },

    removeBlockListener() {},

    getContract() {
      return {
        async evaluateTransaction() {
          return Buffer.from(JSON.stringify(ledger));
        },

        createTransaction() {
          state.submissions++;
          throw new Error("SUBMISSION_FORBIDDEN");
        },
      };
    },
  };

  const gatewayFactory = async () => ({
    getNetwork: async () => network,
    disconnect: async () => {
      state.disconnects++;
    },
  });

  const document = Buffer.from(JSON.stringify({
    referralId: ID,
    storedAt: NOW,
    payload,
  }));

  const minioClient = {
    async getObject() {
      state.storageReads++;
      return Readable.from([document]);
    },
  };

  return { gatewayFactory, minioClient, state };
}

function registry(db) {
  return db.prepare(`
    SELECT status, fabric_transaction_id
    FROM referral_registry WHERE referral_id = ?
  `).get(ID);
}

async function reconcile(db, mocked) {
  return reconcileProductionAttempt({
    db,
    referralId: ID,
    gatewayFactory: mocked.gatewayFactory,
    minioClient: mocked.minioClient,
    bucket: "synthetic-only",
  });
}

test("verified Fabric and MinIO evidence commits SQLite once", async () => {
  const db = fixture();

  try {
    const mocked = mocks();
    const result = await reconcile(db, mocked);

    assert.equal(result.status, "committed");
    assert.equal(result.transactionId, TXID);

    assert.deepEqual(registry(db), {
      status: "committed",
      fabric_transaction_id: TXID,
    });

    assert.equal(mocked.state.submissions, 0);

    const second = await reconcile(db, mocked);
    assert.equal(second.status, "committed");
    assert.equal(mocked.state.storageReads, 1);
    assert.equal(mocked.state.submissions, 0);
  } finally {
    db.close();
  }
});

test("ledger hash mismatch never finalizes SQLite", async () => {
  const db = fixture();

  try {
    const mocked = mocks({
      ledgerOverride: { recordHash: "c".repeat(64) },
    });

    const result = await reconcile(db, mocked);

    assert.equal(result.status, "pending_evidence");
    assert.equal(result.reason, "LEDGER_METADATA_MISMATCH");
    assert.equal(result.allowRegistryCommit, false);
    assert.equal(registry(db).status, "pending_ledger");
    assert.equal(registry(db).fabric_transaction_id, null);
    assert.equal(mocked.state.submissions, 0);
  } finally {
    db.close();
  }
});

test("invalid Fabric transaction cannot finalize SQLite", async () => {
  const db = fixture();

  try {
    const mocked = mocks({ valid: false });
    const result = await reconcile(db, mocked);

    assert.equal(result.status, "pending_evidence");
    assert.equal(result.reason, "FABRIC_FINALITY_UNCONFIRMED");
    assert.equal(registry(db).status, "pending_ledger");
    assert.equal(registry(db).fabric_transaction_id, null);
    assert.equal(mocked.state.submissions, 0);
  } finally {
    db.close();
  }
});
