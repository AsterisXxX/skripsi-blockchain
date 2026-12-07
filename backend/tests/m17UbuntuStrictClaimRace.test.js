import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";

import {
  migrateFabricSubmissionJournalV3,
} from "../src/services/fabricSubmissionJournalMigrationV3.js";

import {
  migrateTxIdOwnershipCandidateV3,
} from "../src/services/fabricSubmissionOwnershipTxIdCandidateV3.js";

import {
  migrateAdmissionCandidateV3,
} from "../src/services/fabricAdmissionCandidateV3.js";

import {
  migrateSubmissionContextM17,
  persistSubmissionContextM17,
} from "../src/services/fabricSubmissionContextM17.js";

import {
  claimUbuntuM17StrictCandidate,
} from "../src/services/m17UbuntuStrictClaimCandidate.js";

const REF = "M17STRICTRACE001";
const HASH = "a".repeat(64);
const TX_A = "b".repeat(64);
const TX_B = "c".repeat(64);
const TIME = "2026-12-01T12:00:00.000Z";
const PATIENT = "SYNTHETIC001";

const moduleUrl = new URL(
  "../src/services/m17UbuntuStrictClaimCandidate.js",
  import.meta.url,
).href;

function open(path) {
  const db = new Database(path);
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  return db;
}

function fixture(t) {
  const dir = mkdtempSync(
    join(tmpdir(), "nexusmed-strict-race-"),
  );

  const path = join(dir, "synthetic.sqlite");

  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const db = open(path);

  try {
    db.exec(`
      CREATE TABLE referral_registry (
        referral_id TEXT PRIMARY KEY,
        document_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        fabric_transaction_id TEXT
      );
    `);

    migrateFabricSubmissionJournalV3(db);
    migrateTxIdOwnershipCandidateV3(db);
    migrateAdmissionCandidateV3(db);
    migrateSubmissionContextM17(db);

    db.prepare(`
      INSERT INTO referral_registry
        (referral_id, document_hash, status)
      VALUES (?, ?, 'pending_ledger')
    `).run(REF, HASH);

    db.prepare(`
      INSERT INTO fabric_submission_admission_candidate_v3
        (referral_id, document_hash)
      VALUES (?, ?)
    `).run(REF, HASH);

    persistSubmissionContextM17(db, {
      referralId: REF,
      documentHash: HASH,
      patientId: PATIENT,
      timestamp: TIME,
    });
  } finally {
    db.close();
  }

  return path;
}

function input(transactionId) {
  return {
    referralId: REF,
    documentHash: HASH,
    patientId: PATIENT,
    timestamp: TIME,
    transactionId,
    owner: "legacy",
  };
}

function ownership(db) {
  return db.prepare(`
    SELECT referral_id, owner, transaction_id
    FROM fabric_submission_ownership_txid_candidate_v3
  `).all();
}

test("failed ownership INSERT rolls back strict claim", t => {
  const path = fixture(t);
  const db = open(path);

  try {
    db.exec(`
      CREATE TRIGGER strict_test_reject_insert
      BEFORE INSERT ON fabric_submission_ownership_txid_candidate_v3
      BEGIN
        SELECT RAISE(ABORT, 'SYNTHETIC_INSERT_FAILURE');
      END;
    `);

    assert.throws(
      () => claimUbuntuM17StrictCandidate(db, input(TX_A)),
      /SYNTHETIC_INSERT_FAILURE/,
    );

    assert.equal(ownership(db).length, 0);

    const context = db.prepare(`
      SELECT COUNT(*) AS total
      FROM fabric_submission_context_m17
      WHERE referral_id = ?
    `).get(REF);

    assert.equal(context.total, 1);

    db.exec("DROP TRIGGER strict_test_reject_insert");

    const result = claimUbuntuM17StrictCandidate(
      db, input(TX_A),
    );

    assert.equal(result.status, "claimed");
    assert.equal(ownership(db).length, 1);

    console.log("STRICT_ROLLBACK=PASS");
    console.log("RECOVERY_AFTER_FAILED_CLAIM=PASS");
  } finally {
    db.close();
  }
});

const workerSource = `
import Database from "better-sqlite3";

const [path, txid, url] = process.argv.slice(1);
const { claimUbuntuM17StrictCandidate } = await import(url);

const db = new Database(path);
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");

let started = false;

process.on("message", message => {
  if (message !== "go" || started) return;
  started = true;

  let result;

  try {
    claimUbuntuM17StrictCandidate(db, {
      referralId: "${REF}",
      documentHash: "${HASH}",
      patientId: "${PATIENT}",
      timestamp: "${TIME}",
      transactionId: txid,
      owner: "legacy",
    });
    result = "claimed";
  } catch {
    result = "rejected";
  }

  db.close();
  process.send({ result, txid }, () => process.exit(0));
});

process.send({ ready: true });
`;

function startWorker(path, txid) {
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", workerSource,
      path, txid, moduleUrl],
    {
      cwd: process.cwd(),
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", data => { stderr += data; });

  let readyResolve, readyReject;
  let resultResolve, resultReject;

  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  const result = new Promise((resolve, reject) => {
    resultResolve = resolve;
    resultReject = reject;
  });

  child.on("message", message => {
    if (message?.ready) readyResolve();
    if (message?.result) resultResolve(message);
  });

  child.on("error", error => {
    readyReject(error);
    resultReject(error);
  });

  child.on("exit", (code) => {
    if (code !== 0) {
      const error = new Error(
        `WORKER_EXIT_${code}: ${stderr.slice(0, 300)}`,
      );
      readyReject(error);
      resultReject(error);
    } else {
      // Prevent unresolved readiness/result promises on
      // an unexpected clean exit.
      readyReject(new Error("WORKER_EXIT_BEFORE_READY"));
      resultReject(new Error("WORKER_EXIT_BEFORE_RESULT"));
    }
  });

  return { child, ready, result };
}

test(
  "independent processes cannot claim two TxIDs",
  { timeout: 20000 },
  async t => {
    const path = fixture(t);

    const a = startWorker(path, TX_A);
    const b = startWorker(path, TX_B);

    t.after(() => {
      for (const worker of [a, b]) {
        if (worker.child.exitCode === null) {
          worker.child.kill();
        }
      }
    });

    await Promise.all([a.ready, b.ready]);

    a.child.send("go");
    b.child.send("go");

    const results = await Promise.all([
      a.result,
      b.result,
    ]);

    const claimed = results.filter(
      x => x.result === "claimed",
    );

    const rejected = results.filter(
      x => x.result === "rejected",
    );

    assert.equal(claimed.length, 1);
    assert.equal(rejected.length, 1);

    const db = open(path);
    try {
      const rows = ownership(db);

      assert.equal(rows.length, 1);
      assert.equal(rows[0].referral_id, REF);
      assert.equal(rows[0].transaction_id, claimed[0].txid);

      console.log("MULTIPROCESS_SINGLE_WINNER=PASS");
      console.log("DURABLE_TXID_MATCH=PASS");
    } finally {
      db.close();
    }
  },
);

test(
  "strict ownership survives abrupt process exit",
  { timeout: 20000 },
  t => {
    const path = fixture(t);

    const crashWorker = `
import Database from "better-sqlite3";

const [path, url] = process.argv.slice(1);
const { claimUbuntuM17StrictCandidate } = await import(url);

const db = new Database(path);
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");

claimUbuntuM17StrictCandidate(db, {
  referralId: "${REF}",
  documentHash: "${HASH}",
  patientId: "${PATIENT}",
  timestamp: "${TIME}",
  transactionId: "${TX_A}",
  owner: "legacy",
});

// Simulate abrupt process termination after durable claim.
// Do not close the DB gracefully.
process.exit(42);
`;



    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        crashWorker,
        path,
        moduleUrl,
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 10000,
      },
    );

    assert.equal(
      child.status,
      42,
      child.stderr,
    );

    const db = open(path);

    try {
      const rows = ownership(db);

      assert.equal(rows.length, 1);
      assert.equal(rows[0].transaction_id, TX_A);

      assert.throws(() =>
        claimUbuntuM17StrictCandidate(
          db,
          input(TX_B),
        ),
      );

      assert.deepEqual(ownership(db), rows);

      console.log("CRASH_CLAIM_DURABILITY=PASS");
      console.log("POST_CRASH_SECOND_CLAIM=REJECTED");
      console.log("FABRIC_SUBMISSION=NOT_INVOKED");
    } finally {
      db.close();
    }
  },
);
