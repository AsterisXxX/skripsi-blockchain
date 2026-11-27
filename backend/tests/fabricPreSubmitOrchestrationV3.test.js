import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  prepareFabricSubmissionV3,
  findFabricSubmissionV3,
} from "../src/services/fabricSubmissionJournalV3.js";

const REF = "REF-SYNTH-025";
const PAT = "PAT-SYNTH-025";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-11-18T11:20:00.000Z";

function setup() {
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
      status TEXT NOT NULL CHECK (status = 'prepared')
    );
  `);

  db.prepare(`
    INSERT INTO referral_registry VALUES (?, ?, ?)
  `).run(REF, HASH, "pending_ledger");

  return db;
}

function fakeContract({
  db,
  events,
  transactionId = TX,
  submitError = null,
}) {
  let created = 0;
  let submitted = 0;

  const transaction = {
    setEndorsingOrganizations(...organizations) {
      events.push(["endorsers", ...organizations]);
    },

    getTransactionId() {
      events.push(["getTxId"]);
      return transactionId;
    },

    async submit(...args) {
      events.push(["submit"]);
      submitted++;

      // Journal must already be persisted.
      const journal = findFabricSubmissionV3(db, REF);

      assert.ok(journal);
      assert.equal(journal.transaction_id, transactionId);
      assert.equal(journal.submission_timestamp, TIME);
      assert.equal(journal.status, "prepared");

      assert.deepEqual(args, [
        REF,
        PAT,
        "Org2MSP",
        HASH,
        TIME,
      ]);

      if (submitError) {
        throw submitError;
      }

      return Buffer.from("synthetic-success");
    },
  };

  return {
    createTransaction(name) {
      events.push(["create", name]);
      created++;
      return transaction;
    },

    stats() {
      return { created, submitted };
    },
  };
}

/**
 * Test-only candidate orchestration.
 *
 * Does not create a Fabric connection.
 * The transaction object is an injected mock.
 * Production fabricService.js is NOT modified.
 */
async function prepareThenSubmit({
  db,
  contract,
  timestamp = TIME,
  documentHash = HASH,
}) {
  const transaction = contract.createTransaction(
    "CreateReferral"
  );

  transaction.setEndorsingOrganizations(
    "Org1MSP",
    "Org2MSP"
  );

  const transactionId = transaction.getTransactionId();

  // This MUST complete before submit().
  const prepared = prepareFabricSubmissionV3(db, {
    referralId: REF,
    transactionId,
    documentHash,
    timestamp,
  });

  await transaction.submit(
    REF,
    PAT,
    "Org2MSP",
    documentHash,
    timestamp
  );

  // Returning from submit is not authorization
  // to mutate registry in this candidate.
  return {
    transactionId: prepared.transactionId,
    journalStatus: prepared.status,
    allowRegistryCommit: false,
    allowFabricRetry: false,
  };
}

function journal(db) {
  return findFabricSubmissionV3(db, REF);
}

function referralStatus(db) {
  return db.prepare(`
    SELECT status FROM referral_registry
    WHERE referral_id = ?
  `).get(REF).status;
}

test("TxID is journaled before the same object submits", async () => {
  const db = setup();

  try {
    const events = [];
    const contract = fakeContract({ db, events });

    const result = await prepareThenSubmit({
      db,
      contract,
    });

    assert.deepEqual(events, [
      ["create", "CreateReferral"],
      ["endorsers", "Org1MSP", "Org2MSP"],
      ["getTxId"],
      ["submit"],
    ]);

    assert.equal(result.transactionId, TX);
    assert.equal(result.journalStatus, "prepared");
    assert.equal(result.allowRegistryCommit, false);
    assert.equal(result.allowFabricRetry, false);

    assert.deepEqual(contract.stats(), {
      created: 1,
      submitted: 1,
    });
  } finally {
    db.close();
  }
});

test("journal failure prevents Fabric submission", async () => {
  const db = setup();

  try {
    const events = [];
    const contract = fakeContract({ db, events });

    db.prepare(`
      UPDATE referral_registry
      SET status = 'pending_storage'
      WHERE referral_id = ?
    `).run(REF);

    await assert.rejects(
      prepareThenSubmit({ db, contract }),
      /REFERRAL_NOT_PENDING_LEDGER/
    );

    assert.equal(contract.stats().submitted, 0);
    assert.equal(journal(db), null);
  } finally {
    db.close();
  }
});

test("hash mismatch prevents Fabric submission", async () => {
  const db = setup();

  try {
    const events = [];
    const contract = fakeContract({ db, events });

    await assert.rejects(
      prepareThenSubmit({
        db,
        contract,
        documentHash: "c".repeat(64),
      }),
      /REFERRAL_DOCUMENT_HASH_MISMATCH/
    );

    assert.equal(contract.stats().submitted, 0);
    assert.equal(journal(db), null);
  } finally {
    db.close();
  }
});

test("invalid SDK TxID prevents submission", async () => {
  const db = setup();

  try {
    const events = [];
    const contract = fakeContract({
      db,
      events,
      transactionId: "invalid-txid",
    });

    await assert.rejects(
      prepareThenSubmit({ db, contract }),
      /INVALID_FABRIC_SUBMISSION_METADATA/
    );

    assert.equal(contract.stats().submitted, 0);
    assert.equal(journal(db), null);
  } finally {
    db.close();
  }
});

test("Fabric timeout retains prepared journal", async () => {
  const db = setup();

  try {
    const events = [];
    const contract = fakeContract({
      db,
      events,
      submitError: new Error("SYNTHETIC_TIMEOUT"),
    });

    await assert.rejects(
      prepareThenSubmit({ db, contract }),
      /SYNTHETIC_TIMEOUT/
    );

    assert.equal(contract.stats().submitted, 1);
    assert.equal(journal(db).transaction_id, TX);
    assert.equal(journal(db).status, "prepared");
    assert.equal(referralStatus(db), "pending_ledger");
  } finally {
    db.close();
  }
});

test("duplicate journal blocks new submission", async () => {
  const db = setup();

  try {
    prepareFabricSubmissionV3(db, {
      referralId: REF,
      transactionId: TX,
      documentHash: HASH,
      timestamp: TIME,
    });

    const events = [];
    const contract = fakeContract({
      db,
      events,
      transactionId: "d".repeat(64),
    });

    await assert.rejects(
      prepareThenSubmit({ db, contract }),
      error =>
        error.code?.startsWith("SQLITE_CONSTRAINT")
    );

    assert.equal(contract.stats().submitted, 0);
    assert.equal(journal(db).transaction_id, TX);
  } finally {
    db.close();
  }
});

test("successful mock submit does not commit registry", async () => {
  const db = setup();

  try {
    const contract = fakeContract({
      db,
      events: [],
    });

    await prepareThenSubmit({ db, contract });

    assert.equal(referralStatus(db), "pending_ledger");
    assert.equal(journal(db).status, "prepared");
  } finally {
    db.close();
  }
});

test("timestamp is identical in journal and submission", async () => {
  const db = setup();

  try {
    const contract = fakeContract({
      db,
      events: [],
    });

    await prepareThenSubmit({ db, contract });

    assert.equal(
      journal(db).submission_timestamp,
      TIME
    );
  } finally {
    db.close();
  }
});

test("candidate result excludes patient ID and hash", async () => {
  const db = setup();

  try {
    const contract = fakeContract({
      db,
      events: [],
    });

    const result = await prepareThenSubmit({
      db,
      contract,
    });

    const output = JSON.stringify(result);

    assert.equal(output.includes(PAT), false);
    assert.equal(output.includes(HASH), false);
  } finally {
    db.close();
  }
});
