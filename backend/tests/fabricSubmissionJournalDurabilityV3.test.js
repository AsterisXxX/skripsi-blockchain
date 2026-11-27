import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  prepareFabricSubmissionV3,
  findFabricSubmissionV3,
} from "../src/services/fabricSubmissionJournalV3.js";

const REF = "REF-SYNTH-DURABLE";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-11-18T10:00:00.000Z";

async function withDatabase(callback) {
  const dir = await mkdtemp(
    join(tmpdir(), "nexusmed-m15-journal-")
  );

  const filename = join(dir, "synthetic.db");

  function open() {
    const db = new Database(filename);
    db.pragma("foreign_keys = ON");
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = FULL");
    db.pragma("busy_timeout = 1000");
    return db;
  }

  try {
    const db = open();

    try {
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
          status TEXT NOT NULL CHECK (
            status = 'prepared'
          ),
          FOREIGN KEY (referral_id)
            REFERENCES referral_registry(referral_id)
        );
      `);

      db.prepare(`
        INSERT INTO referral_registry
          (referral_id, document_hash, status)
        VALUES (?, ?, 'pending_ledger')
      `).run(REF, HASH);
    } finally {
      db.close();
    }

    await callback({ open });
  } finally {
    await rm(dir, {
      recursive: true,
      force: true,
    });
  }
}

function input(changes = {}) {
  return {
    referralId: REF,
    transactionId: TX,
    documentHash: HASH,
    timestamp: TIME,
    ...changes,
  };
}

function status(db) {
  return db.prepare(`
    SELECT status FROM referral_registry
    WHERE referral_id = ?
  `).get(REF).status;
}

test("prepared TxID survives SQLite close and reopen", async () => {
  await withDatabase(async ({ open }) => {
    const first = open();

    try {
      prepareFabricSubmissionV3(first, input());
    } finally {
      first.close();
    }

    const second = open();

    try {
      const found = findFabricSubmissionV3(second, REF);

      assert.equal(found.transaction_id, TX);
      assert.equal(found.document_hash, HASH);
      assert.equal(found.submission_timestamp, TIME);
      assert.equal(found.status, "prepared");
    } finally {
      second.close();
    }
  });
});

test("restart never upgrades prepared to committed", async () => {
  await withDatabase(async ({ open }) => {
    const first = open();

    try {
      prepareFabricSubmissionV3(first, input());
    } finally {
      first.close();
    }

    const second = open();

    try {
      assert.equal(status(second), "pending_ledger");
      assert.equal(
        findFabricSubmissionV3(second, REF).status,
        "prepared"
      );
    } finally {
      second.close();
    }
  });
});

test("reopened connection cannot overwrite TxID", async () => {
  await withDatabase(async ({ open }) => {
    const first = open();

    try {
      prepareFabricSubmissionV3(first, input());
    } finally {
      first.close();
    }

    const second = open();

    try {
      assert.throws(
        () => prepareFabricSubmissionV3(
          second,
          input({ transactionId: "c".repeat(64) })
        ),
        error =>
          error.code?.startsWith("SQLITE_CONSTRAINT")
      );

      assert.equal(
        findFabricSubmissionV3(second, REF).transaction_id,
        TX
      );
    } finally {
      second.close();
    }
  });
});

test("two connections cannot prepare same referral twice", async () => {
  await withDatabase(async ({ open }) => {
    const first = open();
    const second = open();

    try {
      prepareFabricSubmissionV3(first, input());

      assert.throws(
        () => prepareFabricSubmissionV3(
          second,
          input({ transactionId: "d".repeat(64) })
        ),
        error =>
          error.code?.startsWith("SQLITE_CONSTRAINT")
      );

      assert.equal(
        findFabricSubmissionV3(second, REF).transaction_id,
        TX
      );

      assert.equal(status(first), "pending_ledger");
    } finally {
      second.close();
      first.close();
    }
  });
});

test("invalid referral status leaves no durable journal", async () => {
  await withDatabase(async ({ open }) => {
    const first = open();

    try {
      first.prepare(`
        UPDATE referral_registry
        SET status = 'pending_storage'
        WHERE referral_id = ?
      `).run(REF);

      assert.throws(
        () => prepareFabricSubmissionV3(first, input()),
        /REFERRAL_NOT_PENDING_LEDGER/
      );
    } finally {
      first.close();
    }

    const second = open();

    try {
      assert.equal(findFabricSubmissionV3(second, REF), null);
      assert.equal(status(second), "pending_storage");
    } finally {
      second.close();
    }
  });
});

test("journal remains prepared without any Fabric call", async () => {
  await withDatabase(async ({ open }) => {
    const first = open();

    try {
      const prepared = prepareFabricSubmissionV3(
        first,
        input()
      );

      assert.equal(prepared.status, "prepared");
      assert.equal(prepared.allowFabricRetry, false);
      assert.equal(prepared.allowRegistryCommit, false);
    } finally {
      first.close();
    }

    const second = open();

    try {
      const found = findFabricSubmissionV3(second, REF);

      assert.equal(found.status, "prepared");
      assert.equal(status(second), "pending_ledger");
    } finally {
      second.close();
    }
  });
});
