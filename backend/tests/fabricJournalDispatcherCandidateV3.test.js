import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  dispatchFabricJournalCandidateV3 as dispatch,
} from "../src/services/fabricJournalDispatcherCandidateV3.js";

import {
  migrateFabricSubmissionJournalV3,
} from "../src/services/fabricSubmissionJournalMigrationV3.js";

import {
  findFabricSubmissionV3,
} from "../src/services/fabricSubmissionJournalV3.js";

const REF = "REF-SYNTH-043";
const PAT = "PAT-SYNTH-043";
const HASH = "a".repeat(64);
const TIME = "2026-11-19T00:15:00.000Z";

function fixture(withSchema = true) {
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

  if (withSchema) {
    migrateFabricSubmissionJournalV3(db);
  }

  return db;
}

function mockContract(db) {
  const calls = {
    created: 0,
    submitted: 0,
  };

  return {
    calls,
    contract: {
      createTransaction(name) {
        assert.equal(name, "CreateReferral");
        calls.created++;

        const txId = calls.created
          .toString(16)
          .padStart(64, "0");

        return {
          setEndorsingOrganizations(...orgs) {
            assert.deepEqual(orgs, [
              "Org1MSP",
              "Org2MSP",
            ]);
          },

          getTransactionId() {
            return txId;
          },

          async submit(...args) {
            calls.submitted++;

            const saved = findFabricSubmissionV3(db, REF);

            assert.equal(saved.transaction_id, txId);
            assert.equal(saved.status, "prepared");

            assert.deepEqual(args, [
              REF, PAT, "Org2MSP", HASH, TIME,
            ]);

            return Buffer.from("synthetic-response");
          },
        };
      },
    },
  };
}

function input(db, contract, changes = {}) {
  return {
    db,
    contract,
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

test("combined path prepares journal before submit", async () => {
  const db = fixture();

  try {
    const { contract, calls } = mockContract(db);

    const result = await dispatch(input(db, contract));

    assert.equal(result.path, "journal_candidate");
    assert.equal(result.status, "pending_evidence");
    assert.equal(calls.created, 1);
    assert.equal(calls.submitted, 1);
    assert.equal(result.allowRegistryCommit, false);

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

test("disabled mode selects legacy without submitting", async () => {
  const db = fixture();

  try {
    const { contract, calls } = mockContract(db);

    const result = await dispatch(input(db, contract, {
      mode: "disabled",
    }));

    assert.equal(result.path, "legacy_selected");
    assert.equal(result.allowFabricSubmit, false);
    assert.equal(calls.created, 0);
    assert.equal(calls.submitted, 0);
  } finally {
    db.close();
  }
});

test("disabled mode permits absent journal schema as selection only", async () => {
  const db = fixture(false);

  try {
    const { contract, calls } = mockContract(db);

    const result = await dispatch(input(db, contract, {
      mode: "disabled",
    }));

    assert.equal(result.path, "legacy_selected");
    assert.equal(calls.submitted, 0);
  } finally {
    db.close();
  }
});

test("disabled after prior attempt blocks fallback", async () => {
  const db = fixture();

  try {
    const { contract, calls } = mockContract(db);

    await dispatch(input(db, contract));

    const result = await dispatch(input(db, contract, {
      mode: "disabled",
    }));

    assert.equal(result.path, "blocked");
    assert.equal(result.allowFabricRetry, false);
    assert.equal(calls.created, 1);
    assert.equal(calls.submitted, 1);
  } finally {
    db.close();
  }
});

test("repeated candidate request blocks second submit", async () => {
  const db = fixture();

  try {
    const { contract, calls } = mockContract(db);

    await dispatch(input(db, contract));

    const second = await dispatch(input(db, contract));

    assert.equal(second.path, "blocked");
    assert.equal(calls.created, 1);
    assert.equal(calls.submitted, 1);
  } finally {
    db.close();
  }
});

test("competing requests produce only one submit", async () => {
  const db = fixture();

  try {
    const { contract, calls } = mockContract(db);

    const results = await Promise.allSettled([
      dispatch(input(db, contract)),
      dispatch(input(db, contract)),
    ]);

    const successfulSubmissions = results.filter(
      x => x.status === "fulfilled" &&
        x.value.path === "journal_candidate"
    );

    assert.equal(successfulSubmissions.length, 1);
    assert.equal(calls.submitted, 1);

    assert.equal(
      db.prepare(`
        SELECT COUNT(*) AS total
        FROM fabric_submission_journal_v3
      `).get().total,
      1
    );
  } finally {
    db.close();
  }
});

test("schema drift blocks both modes", async () => {
  const db = fixture();

  try {
    db.exec(`
      DROP TRIGGER trg_fabric_journal_v3_no_update
    `);

    const { contract, calls } = mockContract(db);

    for (const mode of ["disabled", "prepare_only"]) {
      await assert.rejects(
        dispatch(input(db, contract, { mode })),
        /FABRIC_JOURNAL_SCHEMA_DRIFT/
      );
    }

    assert.equal(calls.created, 0);
    assert.equal(calls.submitted, 0);
  } finally {
    db.close();
  }
});

test("failed journal preparation prevents submit", async () => {
  const db = fixture();

  try {
    // Simulate a schema disappearing after path
    // selection but before durable preparation.
    const { contract, calls } = mockContract(db);

    const original = contract.createTransaction;

    contract.createTransaction = function (name) {
      const tx = original(name);

      db.exec(`
        DROP TRIGGER trg_fabric_journal_v3_no_update;
        DROP TRIGGER trg_fabric_journal_v3_no_delete;
        DROP TABLE fabric_submission_journal_v3;
      `);

      return tx;
    };

    await assert.rejects(
      dispatch(input(db, contract))
    );

    assert.equal(calls.submitted, 0);
  } finally {
    db.close();
  }
});
