import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  executeFabricJournalGatewayV3 as execute,
} from "../src/services/fabricJournalGatewayAdapterV3.js";

import {
  migrateFabricSubmissionJournalV3,
} from "../src/services/fabricSubmissionJournalMigrationV3.js";

import {
  findFabricSubmissionV3,
} from "../src/services/fabricSubmissionJournalV3.js";

import {
  migrateTxIdOwnershipCandidateV3,
} from "../src/services/fabricSubmissionOwnershipTxIdCandidateV3.js";

import {
  migrateAdmissionCandidateV3,
} from "../src/services/fabricAdmissionCandidateV3.js";


const REF = "REF-SYNTH-053";
const PAT = "PAT-SECRET-SYNTH-053";
const HASH = "a".repeat(64);
const TXID = "b".repeat(64);
const TIME = "2026-11-19T15:45:00.000Z";

function fixture() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      fabric_transaction_id TEXT
    );
  `);

  db.prepare(`
    INSERT INTO referral_registry
      (referral_id, document_hash, status)
    VALUES (?, ?, 'pending_ledger')
  `).run(REF, HASH);

  migrateFabricSubmissionJournalV3(db);
  migrateTxIdOwnershipCandidateV3(db);
  migrateAdmissionCandidateV3(db);

  // Synthetic admission fixture only.
  // No historical backfill or production migration.
  db.prepare(`
    INSERT INTO fabric_submission_admission_candidate_v3
      (referral_id, document_hash)
    VALUES (?, ?)
  `).run(REF, HASH);

  return db;
}

function fakeGateway(db, options = {}) {
  const calls = {
    factory: 0,
    transaction: 0,
    submit: 0,
    disconnect: 0,
  };

  const gatewayFactory = async () => {
    calls.factory++;

    if (options.connectionFailure) {
      throw new Error("PRIVATE_" + PAT);
    }

    return {
      async getNetwork(channel) {
        assert.equal(channel, "referralchannel");

        return {
          getContract(name) {
            assert.equal(name, "rujukan");

            return {
              createTransaction(method) {
                calls.transaction++;
                assert.equal(method, "CreateReferral");

                return {
                  getTransactionId() {
                    return TXID;
                  },

                  setEndorsingOrganizations(...orgs) {
                    assert.deepEqual(orgs, [
                      "Org1MSP",
                      "Org2MSP",
                    ]);
                  },

                  async submit(...args) {
                    calls.submit++;

                    const saved =
                      findFabricSubmissionV3(db, REF);

                    assert.equal(
                      saved.transaction_id,
                      TXID
                    );
                    assert.equal(
                      saved.status,
                      "prepared"
                    );

                    assert.deepEqual(args, [
                      REF, PAT, "Org2MSP", HASH, TIME,
                    ]);

                    if (options.submitFailure) {
                      throw new Error("PRIVATE_" + PAT);
                    }

                    return Buffer.from("synthetic");
                  },
                };
              },
            };
          },
        };
      },

      async disconnect() {
        calls.disconnect++;
      },
    };
  };

  return { gatewayFactory, calls };
}

function input(db, gatewayFactory, changes = {}) {
  return {
    db,
    gatewayFactory,
    mode: "prepare_only",
    storageConfirmed: true,
    referralId: REF,
    patientId: PAT,
    receiverId: "Org2MSP",
    documentHash: HASH,
    timestamp: TIME,
    ...changes,
  };
}

test("gateway submission uses prepared journal", async () => {
  const db = fixture();

  try {
    const { gatewayFactory, calls } = fakeGateway(db);
    const result = await execute(
      input(db, gatewayFactory)
    );

    assert.equal(result.path, "journal_candidate");
    assert.equal(result.status, "pending_evidence");
    assert.equal(calls.transaction, 1);
    assert.equal(calls.submit, 1);
    assert.equal(calls.disconnect, 1);
    assert.equal(result.allowRegistryCommit, false);
  } finally {
    db.close();
  }
});

test("disabled gate never creates Gateway", async () => {
  const db = fixture();

  try {
    const { gatewayFactory, calls } = fakeGateway(db);

    const result = await execute(
      input(db, gatewayFactory, {
        mode: "disabled",
      })
    );

    assert.equal(result.path, "legacy_selected");
    assert.equal(calls.factory, 0);
    assert.equal(calls.submit, 0);
  } finally {
    db.close();
  }
});

test("prepared journal blocks gateway on repeat", async () => {
  const db = fixture();

  try {
    const { gatewayFactory, calls } = fakeGateway(db);

    await execute(input(db, gatewayFactory));

    const result = await execute(
      input(db, gatewayFactory, {
        mode: "disabled",
      })
    );

    assert.equal(result.path, "blocked");
    assert.equal(calls.factory, 1);
    assert.equal(calls.submit, 1);
  } finally {
    db.close();
  }
});

test("submit failure retains journal and disconnects", async () => {
  const db = fixture();

  try {
    const { gatewayFactory, calls } = fakeGateway(
      db,
      { submitFailure: true }
    );

    await assert.rejects(
      execute(input(db, gatewayFactory)),
      error => {
        assert.equal(
          error.message,
          "FABRIC_JOURNAL_OPERATION_UNCONFIRMED"
        );
        assert.equal(
          error.message.includes(PAT),
          false
        );
        return true;
      }
    );

    assert.equal(calls.submit, 1);
    assert.equal(calls.disconnect, 1);

    assert.equal(
      findFabricSubmissionV3(db, REF).status,
      "prepared"
    );
  } finally {
    db.close();
  }
});

test("connection failure does not prepare journal", async () => {
  const db = fixture();

  try {
    const { gatewayFactory, calls } = fakeGateway(
      db,
      { connectionFailure: true }
    );

    await assert.rejects(
      execute(input(db, gatewayFactory)),
      /FABRIC_JOURNAL_OPERATION_UNCONFIRMED/
    );

    assert.equal(calls.submit, 0);
    assert.equal(findFabricSubmissionV3(db, REF), null);
  } finally {
    db.close();
  }
});
