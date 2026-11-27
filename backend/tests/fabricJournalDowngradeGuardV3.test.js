import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  decideFabricJournalPathV3 as decide,
} from "../src/services/fabricJournalDowngradeGuardV3.js";

import {
  migrateFabricSubmissionJournalV3 as migrate,
} from "../src/services/fabricSubmissionJournalMigrationV3.js";

import {
  prepareFabricSubmissionV3 as prepare,
} from "../src/services/fabricSubmissionJournalV3.js";

const REF = "REF-SYNTH-042";
const HASH = "a".repeat(64);
const TXID = "b".repeat(64);
const TIME = "2026-11-18T17:00:00.000Z";

function fixture(withJournal = false) {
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
    INSERT INTO referral_registry (
      referral_id, document_hash, status
    ) VALUES (?, ?, 'pending_ledger')
  `).run(REF, HASH);

  if (withJournal) {
    migrate(db);
  }

  return db;
}

function prepareAttempt(db) {
  prepare(db, {
    referralId: REF,
    transactionId: TXID,
    documentHash: HASH,
    timestamp: TIME,
  });
}

test("disabled with absent schema selects legacy path", () => {
  const db = fixture();

  try {
    const result = decide({
      db,
      referralId: REF,
    });

    assert.equal(result.path, "legacy");
    assert.equal(result.allowFabricSubmit, false);
  } finally {
    db.close();
  }
});

test("prepare_only requires journal schema", () => {
  const db = fixture();

  try {
    assert.throws(
      () => decide({
        db,
        referralId: REF,
        mode: "prepare_only",
      }),
      /JOURNAL_DOWNGRADE_SCHEMA_REQUIRED/
    );
  } finally {
    db.close();
  }
});

test("disabled with empty journal selects legacy", () => {
  const db = fixture(true);

  try {
    const result = decide({
      db,
      referralId: REF,
      mode: "disabled",
    });

    assert.equal(result.path, "legacy");
  } finally {
    db.close();
  }
});

test("prepare_only selects candidate without attempt", () => {
  const db = fixture(true);

  try {
    const result = decide({
      db,
      referralId: REF,
      mode: "prepare_only",
    });

    assert.equal(result.path, "journal_candidate");
    assert.equal(result.allowFabricSubmit, false);
    assert.equal(result.allowFabricRetry, false);
  } finally {
    db.close();
  }
});

test("disabled gate cannot bypass prepared journal", () => {
  const db = fixture(true);

  try {
    prepareAttempt(db);

    const result = decide({
      db,
      referralId: REF,
      mode: "disabled",
    });

    assert.equal(result.path, "blocked");
    assert.equal(
      result.reason,
      "EXISTING_FABRIC_ATTEMPT_REQUIRES_RECONCILIATION"
    );
  } finally {
    db.close();
  }
});

test("prepare_only cannot overwrite prepared journal", () => {
  const db = fixture(true);

  try {
    prepareAttempt(db);

    const result = decide({
      db,
      referralId: REF,
      mode: "prepare_only",
    });

    assert.equal(result.path, "blocked");
    assert.equal(result.allowFabricRetry, false);
  } finally {
    db.close();
  }
});

test("schema drift fails closed even when disabled", () => {
  const db = fixture(true);

  try {
    db.exec(`
      DROP TRIGGER trg_fabric_journal_v3_no_update
    `);

    assert.throws(
      () => decide({
        db,
        referralId: REF,
        mode: "disabled",
      }),
      /FABRIC_JOURNAL_SCHEMA_DRIFT/
    );
  } finally {
    db.close();
  }
});

test("invalid mode is rejected", () => {
  const db = fixture(true);

  try {
    assert.throws(
      () => decide({
        db,
        referralId: REF,
        mode: "legacy_fallback",
      }),
      /JOURNAL_DOWNGRADE_INVALID_MODE/
    );
  } finally {
    db.close();
  }
});

test("invalid referral ID is rejected", () => {
  const db = fixture(true);

  try {
    assert.throws(
      () => decide({
        db,
        referralId: "../unsafe",
        mode: "disabled",
      }),
      /JOURNAL_DOWNGRADE_INVALID_INPUT/
    );
  } finally {
    db.close();
  }
});

test("decisions never authorize submission or commit", () => {
  for (const mode of ["disabled", "prepare_only"]) {
    const db = fixture(true);

    try {
      for (const existing of [false, true]) {
        if (existing) prepareAttempt(db);

        const result = decide({
          db,
          referralId: REF,
          mode,
        });

        assert.equal(result.allowFabricSubmit, false);
        assert.equal(result.allowFabricRetry, false);
        assert.equal(result.allowRegistryCommit, false);
        assert.equal(JSON.stringify(result).includes(TXID), false);
        assert.equal(JSON.stringify(result).includes(HASH), false);
      }
    } finally {
      db.close();
    }
  }
});
