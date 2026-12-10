import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  runLegacyRecoveryCore,
} from "../src/services/legacyRecoveryCore.js";

const REF = "CRASH_TEST_001";
const HASH = "a".repeat(64);
const TXID = "b".repeat(64);

const moduleUrl = new URL(
  "../src/services/legacyRecoveryCore.js",
  import.meta.url
).href;

const childScript = `
import Database from "better-sqlite3";

const [file, mode, moduleUrl] = process.argv.slice(1);
const { runLegacyRecoveryCore } = await import(moduleUrl);

const db = new Database(file, {
  fileMustExist: true,
});

const id = "CRASH_TEST_001";
const hash = "a".repeat(64);
const txid = "b".repeat(64);

function hardCrash() {
  process.kill(process.pid, "SIGKILL");
  process.exit(99);
}

if (mode === "before") {
  hardCrash();
}

if (mode === "during") {
  db.exec("BEGIN IMMEDIATE");

  db.prepare(\`
    UPDATE referral_registry
    SET status = 'committed',
        fabric_transaction_id = ?
    WHERE referral_id = ?
  \`).run(txid, id);

  // Force termination with an uncommitted transaction.
  hardCrash();
}

if (mode === "after") {
  const result = await runLegacyRecoveryCore({
    db,
    referralId: id,
    discoverTx: async () => ({
      referralId: id,
      documentHash: hash,
      transactionId: txid,
      blockNumber: 34,
      scannedBlocks: 35,
      channel: "referralchannel",
      chaincode: "rujukan",
      functionName: "CreateReferral",
      validationCode: 0,
      matchCount: 1,
    }),
  });

  if (result.status !== "committed") {
    process.exit(98);
  }

  // Commit completed; caller has not received the result.
  hardCrash();
}

process.exit(97);
`;

function fixture() {
  const dir = mkdtempSync(
    path.join(tmpdir(), "nexusmed-crash-")
  );

  const file = path.join(dir, "registry.db");
  const db = new Database(file);

  db.pragma("journal_mode = DELETE");
  db.pragma("synchronous = FULL");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      document_hash TEXT NOT NULL,
      fabric_transaction_id TEXT,
      updated_at TEXT
    );
  `);

  db.prepare(`
    INSERT INTO referral_registry
      (referral_id, status, document_hash)
    VALUES (?, 'pending_ledger', ?)
  `).run(REF, HASH);

  db.close();

  return {
    file,
    cleanup: () => rmSync(dir, {
      recursive: true,
      force: true,
    }),
  };
}

function crash(file, mode) {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      childScript,
      file,
      mode,
      moduleUrl,
    ],
    {
      cwd: path.resolve(
        new URL("../", import.meta.url).pathname
      ),
      encoding: "utf8",
      timeout: 10000,
    }
  );

  if (result.error) throw result.error;

  assert.equal(
    result.signal,
    "SIGKILL",
    result.stderr || `exit=${result.status}`
  );
}

function reopen(file) {
  const db = new Database(file, {
    fileMustExist: true,
  });

  assert.equal(
    db.pragma("integrity_check", {
      simple: true,
    }),
    "ok"
  );

  return db;
}

function state(db) {
  return db.prepare(`
    SELECT status, fabric_transaction_id
    FROM referral_registry
    WHERE referral_id = ?
  `).get(REF);
}

test("crash before finalization preserves pending", () => {
  const fx = fixture();

  try {
    crash(fx.file, "before");

    const db = reopen(fx.file);
    try {
      assert.deepEqual(state(db), {
        status: "pending_ledger",
        fabric_transaction_id: null,
      });
    } finally {
      db.close();
    }
  } finally {
    fx.cleanup();
  }
});

test("crash during uncommitted SQLite transaction rolls back", () => {
  const fx = fixture();

  try {
    crash(fx.file, "during");

    const db = reopen(fx.file);
    try {
      assert.deepEqual(state(db), {
        status: "pending_ledger",
        fabric_transaction_id: null,
      });
    } finally {
      db.close();
    }
  } finally {
    fx.cleanup();
  }
});

test("crash after atomic recovery preserves committed status", () => {
  const fx = fixture();

  try {
    crash(fx.file, "after");

    const db = reopen(fx.file);

    try {
      assert.deepEqual(state(db), {
        status: "committed",
        fabric_transaction_id: TXID,
      });
    } finally {
      db.close();
    }
  } finally {
    fx.cleanup();
  }
});

test("restart after committed crash does not rediscover", async () => {
  const fx = fixture();

  try {
    crash(fx.file, "after");

    const db = reopen(fx.file);

    try {
      let calls = 0;

      const result = await runLegacyRecoveryCore({
        db,
        referralId: REF,
        discoverTx: async () => {
          calls++;
          throw new Error("SHOULD_NOT_RUN");
        },
      });

      assert.equal(result.status, "not_pending");
      assert.equal(calls, 0);

      assert.deepEqual(state(db), {
        status: "committed",
        fabric_transaction_id: TXID,
      });
    } finally {
      db.close();
    }
  } finally {
    fx.cleanup();
  }
});
