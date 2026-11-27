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

const REF = "REF-OWNERSHIP-066";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-11-19T16:42:00.000Z";

function fixture(status = "pending_ledger") {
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
    VALUES (?, ?, ?)
  `).run(REF, HASH, status);

  migrateFabricSubmissionJournalV3(db);
  migrateOwnershipPrototypeV3(db);

  return db;
}

function claim(db, owner, overrides = {}) {
  return claimSubmissionPrototypeV3(db, {
    referralId: REF,
    documentHash: HASH,
    owner,
    transactionId: TX,
    timestamp: TIME,
    ...overrides,
  });
}

function count(db, table) {
  const allowed = [
    "fabric_submission_ownership_proto_v3",
    "fabric_submission_journal_v3",
  ];

  assert.ok(allowed.includes(table));

  return db.prepare(
    `SELECT COUNT(*) AS n FROM ${table}`
  ).get().n;
}

test("legacy ownership blocks journal ownership", () => {
  const db = fixture();

  try {
    claim(db, "legacy");

    assert.throws(
      () => claim(db, "journal"),
      /OWNERSHIP_ALREADY_CLAIMED/
    );

    assert.equal(
      count(db, "fabric_submission_ownership_proto_v3"), 1
    );
    assert.equal(
      count(db, "fabric_submission_journal_v3"), 0
    );
  } finally {
    db.close();
  }
});

test("journal ownership blocks legacy ownership", () => {
  const db = fixture();

  try {
    claim(db, "journal");

    assert.throws(
      () => claim(db, "legacy"),
      /OWNERSHIP_EXISTING_JOURNAL/
    );

    assert.equal(
      count(db, "fabric_submission_ownership_proto_v3"), 1
    );
    assert.equal(
      count(db, "fabric_submission_journal_v3"), 1
    );
  } finally {
    db.close();
  }
});

test("journal failure rolls back ownership", () => {
  const db = fixture();

  try {
    assert.throws(
      () => claim(db, "journal", {
        transactionId: "invalid",
      }),
      /INVALID_FABRIC_SUBMISSION_METADATA/
    );

    assert.equal(
      count(db, "fabric_submission_ownership_proto_v3"), 0
    );
    assert.equal(
      count(db, "fabric_submission_journal_v3"), 0
    );
  } finally {
    db.close();
  }
});

test("committed referral cannot claim ownership", () => {
  const db = fixture("committed");

  try {
    assert.throws(
      () => claim(db, "legacy"),
      /OWNERSHIP_REGISTRY_NOT_READY/
    );

    assert.equal(
      count(db, "fabric_submission_ownership_proto_v3"), 0
    );
  } finally {
    db.close();
  }
});

test("ownership claim cannot be repeated", () => {
  const db = fixture();

  try {
    claim(db, "legacy");

    assert.throws(
      () => claim(db, "legacy"),
      /OWNERSHIP_ALREADY_CLAIMED/
    );
  } finally {
    db.close();
  }
});

test("ownership record is immutable", () => {
  const db = fixture();

  try {
    claim(db, "legacy");

    assert.throws(() => {
      db.prepare(`
        DELETE FROM fabric_submission_ownership_proto_v3
        WHERE referral_id = ?
      `).run(REF);
    }, /Ownership cannot be deleted/);
  } finally {
    db.close();
  }
});
