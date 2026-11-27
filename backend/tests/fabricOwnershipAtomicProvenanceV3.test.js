import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  migrateFabricSubmissionJournalV3,
} from "../src/services/fabricSubmissionJournalMigrationV3.js";

import {
  migrateTxIdOwnershipCandidateV3,
  claimTxIdOwnershipCandidateV3,
} from "../src/services/fabricSubmissionOwnershipTxIdCandidateV3.js";

const REF = "REF-ATOMIC-071";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-11-19T17:10:00.000Z";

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

  return db;
}

function ownership(db) {
  return db.prepare(`
    SELECT owner, transaction_id, document_hash
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id = ?
  `).get(REF);
}

function journal(db) {
  return db.prepare(`
    SELECT transaction_id, document_hash, status
    FROM fabric_submission_journal_v3
    WHERE referral_id = ?
  `).get(REF);
}

function claim(db, owner, transactionId = TX) {
  return claimTxIdOwnershipCandidateV3(db, {
    referralId: REF,
    documentHash: HASH,
    owner,
    transactionId,
    timestamp: TIME,
  });
}

/**
 * Mock SDK contract: no network or real Fabric calls.
 * Each transaction owns its own generated TxID.
 */
function fakeContract(db, events, txid = TX) {
  return {
    createTransaction(name) {
      events.push("create:" + name);

      return {
        setEndorsingOrganizations(...orgs) {
          events.push("endorsers:" + orgs.join(","));
        },

        getTransactionId() {
          events.push("getTxId");
          return txid;
        },

        async submit() {
          events.push("submit");

          const stored = ownership(db);
          assert.ok(stored);
          assert.equal(stored.transaction_id, txid);
          assert.equal(stored.document_hash, HASH);

          if (stored.owner === "journal") {
            const prepared = journal(db);
            assert.ok(prepared);
            assert.equal(prepared.transaction_id, txid);
            assert.equal(prepared.status, "prepared");
          }

          return Buffer.from("synthetic");
        },
      };
    },
  };
}

/**
 * Test-only orchestration.
 *
 * Uses the same transaction object for getTxId()
 * and submit(). Never connects to Fabric.
 */
async function runFakeSubmission(db, owner, txid = TX) {
  const events = [];
  const contract = fakeContract(db, events, txid);

  const transaction = contract.createTransaction(
    "CreateReferral"
  );

  transaction.setEndorsingOrganizations(
    "Org1MSP",
    "Org2MSP"
  );

  const transactionId = transaction.getTransactionId();

  claim(db, owner, transactionId);

  await transaction.submit(
    REF,
    "PAT-SYNTH-071",
    "Org2MSP",
    HASH,
    TIME
  );

  return events;
}

test("journal INSERT failure rolls back ownership", () => {
  const db = fixture();

  try {
    // Inject failure specifically during journal INSERT.
    // Ownership INSERT has already occurred in the
    // surrounding SQLite transaction.
    db.exec(`
      CREATE TRIGGER fault_journal_insert_071
      BEFORE INSERT ON fabric_submission_journal_v3
      BEGIN
        SELECT RAISE(
          ABORT,
          'SYNTHETIC_JOURNAL_INSERT_FAILURE'
        );
      END;
    `);

    assert.throws(
      () => claim(db, "journal"),
      /SYNTHETIC_JOURNAL_INSERT_FAILURE/
    );

    // Both writes must have rolled back.
    assert.equal(ownership(db), undefined);
    assert.equal(journal(db), undefined);

    // The registry must remain unchanged.
    const registry = db.prepare(`
      SELECT status, document_hash
      FROM referral_registry
      WHERE referral_id = ?
    `).get(REF);

    assert.equal(registry.status, "pending_ledger");
    assert.equal(registry.document_hash, HASH);
  } finally {
    db.close();
  }
});

test("legacy persists SDK object TxID before submit", async () => {
  const db = fixture();

  try {
    const events = await runFakeSubmission(db, "legacy");

    assert.deepEqual(events, [
      "create:CreateReferral",
      "endorsers:Org1MSP,Org2MSP",
      "getTxId",
      "submit",
    ]);

    assert.equal(ownership(db).owner, "legacy");
    assert.equal(ownership(db).transaction_id, TX);
    assert.equal(journal(db), undefined);
  } finally {
    db.close();
  }
});

test("journal persists same SDK object TxID", async () => {
  const db = fixture();

  try {
    const events = await runFakeSubmission(db, "journal");

    assert.deepEqual(events, [
      "create:CreateReferral",
      "endorsers:Org1MSP,Org2MSP",
      "getTxId",
      "submit",
    ]);

    assert.equal(ownership(db).owner, "journal");
    assert.equal(ownership(db).transaction_id, TX);
    assert.equal(journal(db).transaction_id, TX);
  } finally {
    db.close();
  }
});

test("second SDK transaction cannot reach submit", async () => {
  const db = fixture();

  try {
    await runFakeSubmission(db, "legacy", TX);

    const events = [];
    const secondTxId = "c".repeat(64);
    const contract = fakeContract(db, events, secondTxId);

    const second = contract.createTransaction(
      "CreateReferral"
    );

    const txid = second.getTransactionId();

    assert.throws(
      () => claim(db, "journal", txid),
      error => {
        assert.equal(
          error.code,
          "SQLITE_CONSTRAINT_PRIMARYKEY"
        );
        return true;
      }
    );

    assert.equal(events.includes("submit"), false);
    assert.equal(ownership(db).transaction_id, TX);
    assert.equal(journal(db), undefined);
  } finally {
    db.close();
  }
});
