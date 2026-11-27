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
  migrateOwnershipPrototypeV3,
} from "../src/services/fabricSubmissionOwnershipPrototypeV3.js";

const REF = "REF-OWNERSHIP-067";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-11-19T16:45:00.000Z";

const serviceUrl = new URL(
  "../src/services/fabricSubmissionOwnershipPrototypeV3.js",
  import.meta.url
).href;

function open(path) {
  const db = new Database(path);
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  return db;
}

function fixture(t) {
  const dir = mkdtempSync(
    join(tmpdir(), "nexusmed-owner-race-")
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

    db.prepare(`
      INSERT INTO referral_registry
      (referral_id, document_hash, status)
      VALUES (?, ?, 'pending_ledger')
    `).run(REF, HASH);

    migrateFabricSubmissionJournalV3(db);
    migrateOwnershipPrototypeV3(db);
  } finally {
    db.close();
  }

  return path;
}

function inspect(path) {
  const db = open(path);
  try {
    const owners = db.prepare(`
      SELECT referral_id, owner, document_hash
      FROM fabric_submission_ownership_proto_v3
    `).all();

    const journals = db.prepare(`
      SELECT referral_id, transaction_id
      FROM fabric_submission_journal_v3
    `).all();

    return { owners, journals };
  } finally {
    db.close();
  }
}

const workerSource = `
import Database from "better-sqlite3";

const [path, owner, serviceUrl] = process.argv.slice(1);

const { claimSubmissionPrototypeV3 } =
  await import(serviceUrl);

const db = new Database(path);
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");

process.send({ type: "ready" });

process.on("message", message => {
  if (message?.type !== "go") return;

  let result;

  try {
    claimSubmissionPrototypeV3(db, {
      referralId: "${REF}",
      documentHash: "${HASH}",
      owner,
      transactionId: "${TX}",
      timestamp: "${TIME}",
    });

    result = "claimed";
  } catch {
    result = "rejected";
  }

  db.close();

  process.send(
    { type: "done", result },
    () => process.exit(0)
  );
});
`;

function worker(path, owner) {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      workerSource,
      path,
      owner,
      serviceUrl,
    ],
    {
      cwd: process.cwd(),
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    }
  );

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", data => {
    stderr += data;
  });

  let readyResolve, readyReject;
  let doneResolve, doneReject;

  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  const done = new Promise((resolve, reject) => {
    doneResolve = resolve;
    doneReject = reject;
  });

  child.on("message", message => {
    if (message.type === "ready") readyResolve();

    if (message.type === "done") {
      doneResolve(message.result);
    }
  });

  child.on("error", error => {
    readyReject(error);
    doneReject(error);
  });

  child.on("exit", (code, signal) => {
    if (code !== 0) {
      const error = new Error(
        "WORKER_FAILED " +
        JSON.stringify({ code, signal, stderr })
      );
      readyReject(error);
      doneReject(error);
    }
  });

  return { child, ready, done };
}

async function race(path, first, second) {
  const a = worker(path, first);
  const b = worker(path, second);

  try {
    // Both workers must finish preflight before racing.
    await Promise.all([a.ready, b.ready]);

    a.child.send({ type: "go" });
    b.child.send({ type: "go" });

    return await Promise.all([a.done, b.done]);
  } finally {
    a.child.kill();
    b.child.kill();
  }
}

function verifySingleOwner(path, outcomes) {
  assert.deepEqual(
    [...outcomes].sort(),
    ["claimed", "rejected"]
  );

  const { owners, journals } = inspect(path);

  assert.equal(owners.length, 1);
  assert.equal(owners[0].referral_id, REF);
  assert.equal(owners[0].document_hash, HASH);

  if (owners[0].owner === "journal") {
    assert.equal(journals.length, 1);
    assert.equal(journals[0].transaction_id, TX);
  } else {
    assert.equal(owners[0].owner, "legacy");
    assert.equal(journals.length, 0);
  }
}

test("legacy vs journal: one claim wins", async t => {
  const path = fixture(t);
  const result = await race(path, "legacy", "journal");
  verifySingleOwner(path, result);
});

test("journal vs legacy: one claim wins", async t => {
  const path = fixture(t);
  const result = await race(path, "journal", "legacy");
  verifySingleOwner(path, result);
});

test("ownership survives database reopen", t => {
  const path = fixture(t);
  const db = open(path);

  try {
    db.prepare(`
      INSERT INTO fabric_submission_ownership_proto_v3
      (referral_id, document_hash, owner)
      VALUES (?, ?, 'legacy')
    `).run(REF, HASH);
  } finally {
    db.close();
  }

  const result = inspect(path);

  assert.equal(result.owners.length, 1);
  assert.equal(result.owners[0].owner, "legacy");
});

test("claim survives abrupt child process exit", t => {
  const path = fixture(t);

  const source = `
    import Database from "better-sqlite3";
    const { claimSubmissionPrototypeV3 } =
      await import(process.argv[2]);

    const db = new Database(process.argv[1]);
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");

    claimSubmissionPrototypeV3(db, {
      referralId: "${REF}",
      documentHash: "${HASH}",
      owner: "legacy",
    });

    process.exit(87);
  `;

  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      source,
      path,
      serviceUrl,
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 10000,
    }
  );

  assert.ifError(child.error);
  assert.equal(
    child.status,
    87,
    child.stderr || "Unexpected worker exit"
  );

  const result = inspect(path);

  assert.equal(result.owners.length, 1);
  assert.equal(result.owners[0].owner, "legacy");
  assert.equal(result.journals.length, 0);
});
