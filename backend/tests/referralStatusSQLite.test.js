import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  readSenderReferralStatus,
} from "../src/services/referralStatusService.js";

function setup() {
  const db = new Database(":memory:");

  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      institution_id TEXT NOT NULL,
      status TEXT NOT NULL
    );

    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      sender_institution_id TEXT NOT NULL,
      status TEXT NOT NULL,
      document_hash TEXT NOT NULL,
      fabric_transaction_id TEXT
    );

    INSERT INTO users VALUES
      ('sender1', 'org1', 'active'),
      ('sender2', 'org_other', 'active'),
      ('disabled1', 'org1', 'disabled');

    INSERT INTO referral_registry VALUES
      ('REF_PENDING', 'org1', 'pending_ledger',
       'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
       NULL),

      ('REF_COMMITTED', 'org1', 'committed',
       'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
       'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc');
  `);

  return db;
}

function read(db, referralId, userId, institutionId) {
  return readSenderReferralStatus(db, {
    referralId,
    userId,
    institutionId,
  });
}

test("B01 SQLite sender can read pending", () => {
  const db = setup();

  try {
    const result = read(
      db, "REF_PENDING", "sender1", "org1"
    );

    assert.equal(result.code, 200);
    assert.equal(result.body.status, "pending_ledger");
    assert.equal(result.body.transactionId, undefined);
  } finally {
    db.close();
  }
});

test("B01 SQLite sender can read committed", () => {
  const db = setup();

  try {
    const result = read(
      db, "REF_COMMITTED", "sender1", "org1"
    );

    assert.equal(result.code, 200);
    assert.equal(result.body.status, "committed");
    assert.equal(result.body.transactionId, "c".repeat(64));
  } finally {
    db.close();
  }
});

test("B01 SQLite cross-institution access denied", () => {
  const db = setup();

  try {
    const result = read(
      db, "REF_PENDING", "sender2", "org_other"
    );

    assert.equal(result.code, 404);
    assert.equal(result.body.status, "not_found");
  } finally {
    db.close();
  }
});

test("B01 SQLite disabled user denied", () => {
  const db = setup();

  try {
    const result = read(
      db, "REF_PENDING", "disabled1", "org1"
    );

    assert.equal(result.code, 404);
  } finally {
    db.close();
  }
});

test("B01 SQLite forged institution denied", () => {
  const db = setup();

  try {
    const result = read(
      db, "REF_PENDING", "sender2", "org1"
    );

    assert.equal(result.code, 404);
  } finally {
    db.close();
  }
});

test("B01 SQLite GET does not mutate database", () => {
  const db = setup();

  try {
    const before = db.serialize();

    const result = read(
      db, "REF_PENDING", "sender1", "org1"
    );

    const after = db.serialize();

    assert.equal(result.code, 200);
    assert.deepEqual(after, before);
  } finally {
    db.close();
  }
});
