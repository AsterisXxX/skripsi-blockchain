import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  migrateFabricSubmissionJournalV3,
} from "../src/services/fabricSubmissionJournalMigrationV3.js";

import {
  migrateOwnershipPrototypeV3,
  claimSubmissionPrototypeV3,
} from "../src/services/fabricSubmissionOwnershipPrototypeV3.js";

const REF = "REF-BOUNDARY-068";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-11-19T16:50:00.000Z";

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
  migrateOwnershipPrototypeV3(db);

  return db;
}

function ownerRecord(db) {
  return db.prepare(`
    SELECT owner, document_hash
    FROM fabric_submission_ownership_proto_v3
    WHERE referral_id = ?
  `).get(REF);
}

function journalRecord(db) {
  return db.prepare(`
    SELECT transaction_id, status
    FROM fabric_submission_journal_v3
    WHERE referral_id = ?
  `).get(REF);
}

/**
 * Test-only submission boundary.
 *
 * This does NOT replace the production Fabric service.
 * It deliberately exposes a mock submission callback
 * only after an ownership claim is persisted.
 */
async function simulatedSubmit({
  db,
  owner,
  submit,
  transactionId = TX,
  timestamp = TIME,
}) {
  if (typeof submit !== "function") {
    throw new Error("MOCK_SUBMIT_REQUIRED");
  }

  claimSubmissionPrototypeV3(db, {
    referralId: REF,
    documentHash: HASH,
    owner,
    transactionId,
    timestamp,
  });

  // Verify the durable authorization boundary.
  const ownership = ownerRecord(db);

  if (
    !ownership ||
    ownership.owner !== owner ||
    ownership.document_hash !== HASH
  ) {
    throw new Error("OWNERSHIP_NOT_PERSISTED");
  }

  if (owner === "journal") {
    const journal = journalRecord(db);

    if (
      !journal ||
      journal.transaction_id !== transactionId ||
      journal.status !== "prepared"
    ) {
      throw new Error("JOURNAL_NOT_PREPARED");
    }
  }

  // No SQLite transaction may span this async call.
  try {
    await submit();
  } catch {
    throw new Error("SUBMISSION_OUTCOME_UNKNOWN");
  }

  return Object.freeze({
    status: "pending_evidence",
    allowFabricRetry: false,
    allowRegistryCommit: false,
  });
}

test("legacy submit observes persisted ownership", async () => {
  const db = fixture();

  try {
    let submitted = 0;

    const result = await simulatedSubmit({
      db,
      owner: "legacy",
      submit: async () => {
        assert.equal(ownerRecord(db).owner, "legacy");
        submitted++;
      },
    });

    assert.equal(submitted, 1);
    assert.equal(result.allowFabricRetry, false);
    assert.equal(result.allowRegistryCommit, false);
    assert.equal(journalRecord(db), undefined);
  } finally {
    db.close();
  }
});

test("journal submit observes ownership and prepared TxID", async () => {
  const db = fixture();

  try {
    let submitted = 0;

    const result = await simulatedSubmit({
      db,
      owner: "journal",
      submit: async () => {
        assert.equal(ownerRecord(db).owner, "journal");
        assert.equal(journalRecord(db).transaction_id, TX);
        submitted++;
      },
    });

    assert.equal(submitted, 1);
    assert.equal(result.status, "pending_evidence");
    assert.equal(result.allowRegistryCommit, false);
  } finally {
    db.close();
  }
});

test("legacy then journal cannot double-submit", async () => {
  const db = fixture();

  try {
    let submitted = 0;
    const submit = async () => { submitted++; };

    await simulatedSubmit({
      db, owner: "legacy", submit,
    });

    await assert.rejects(
      simulatedSubmit({
        db, owner: "journal", submit,
      }),
      /OWNERSHIP_ALREADY_CLAIMED/
    );

    assert.equal(submitted, 1);
  } finally {
    db.close();
  }
});

test("journal then legacy cannot double-submit", async () => {
  const db = fixture();

  try {
    let submitted = 0;
    const submit = async () => { submitted++; };

    await simulatedSubmit({
      db, owner: "journal", submit,
    });

    await assert.rejects(
      simulatedSubmit({
        db, owner: "legacy", submit,
      }),
      /OWNERSHIP_EXISTING_JOURNAL/
    );

    assert.equal(submitted, 1);
  } finally {
    db.close();
  }
});

test("unknown outcome retains claim and prevents retry", async () => {
  const db = fixture();

  try {
    let submitted = 0;

    await assert.rejects(
      simulatedSubmit({
        db,
        owner: "legacy",
        submit: async () => {
          submitted++;
          throw new Error("synthetic timeout");
        },
      }),
      /SUBMISSION_OUTCOME_UNKNOWN/
    );

    assert.equal(ownerRecord(db).owner, "legacy");

    await assert.rejects(
      simulatedSubmit({
        db,
        owner: "legacy",
        submit: async () => { submitted++; },
      }),
      /OWNERSHIP_ALREADY_CLAIMED/
    );

    assert.equal(submitted, 1);
  } finally {
    db.close();
  }
});

test("journal preparation failure prevents submit", async () => {
  const db = fixture();

  try {
    let submitted = 0;

    await assert.rejects(
      simulatedSubmit({
        db,
        owner: "journal",
        transactionId: "invalid",
        submit: async () => { submitted++; },
      }),
      /INVALID_FABRIC_SUBMISSION_METADATA/
    );

    assert.equal(submitted, 0);
    assert.equal(ownerRecord(db), undefined);
    assert.equal(journalRecord(db), undefined);
  } finally {
    db.close();
  }
});
