import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  migrateFabricSubmissionJournalV3,
} from '../src/services/fabricSubmissionJournalMigrationV3.js';

import {
  migrateTxIdOwnershipCandidateV3,
} from '../src/services/fabricSubmissionOwnershipTxIdCandidateV3.js';

import {
  migrateAdmissionCandidateV3,
} from '../src/services/fabricAdmissionCandidateV3.js';

const REF = 'B05_CRASH_SYNTH_001';
const HASH = 'a'.repeat(64);
const TX_A = 'b'.repeat(64);
const TX_B = 'c'.repeat(64);
const TIME = '2026-11-30T05:00:00.000Z';

const coordinatorUrl = new URL(
  '../src/services/fabricSubmissionCoordinatorCandidateV3.js',
  import.meta.url
).href;

function open(path) {
  const db = new Database(path);
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}

function fixture(t) {
  const dir = mkdtempSync(
    join(tmpdir(), 'nexusmed-b05-crash-')
  );

  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const path = join(dir, 'synthetic.sqlite');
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
    migrateTxIdOwnershipCandidateV3(db);
    migrateAdmissionCandidateV3(db);

    db.prepare(`
      INSERT INTO fabric_submission_admission_candidate_v3
        (referral_id, document_hash)
      VALUES (?, ?)
    `).run(REF, HASH);

  } finally {
    db.close();
  }

  return path;
}

// Executed only inside synthetic child Node processes.
const workerSource = `
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

const [mode, path, moduleUrl, ref, hash, txA, txB, time] =
  process.argv.slice(1);

const { coordinateFabricSubmissionCandidateV3 } =
  await import(moduleUrl);

const db = new Database(path);
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

const txid = mode === 'writer' ? txA : txB;
let submitted = 0;

const contract = {
  createTransaction(name) {
    assert.equal(name, 'CreateReferral');

    return {
      getTransactionId() {
        return txid;
      },

      setEndorsingOrganizations(...orgs) {
        assert.deepEqual(orgs, ['Org1MSP', 'Org2MSP']);
      },

      async submit() {
        submitted++;

        if (mode === 'writer') {
          throw new Error('SYNTHETIC_SUBMISSION_UNCERTAIN');
        }

        throw new Error('UNEXPECTED_RECOVERY_RESUBMISSION');
      },
    };
  },
};

const submit = () => coordinateFabricSubmissionCandidateV3({
  db,
  contract,
  owner: 'legacy',
  referralId: ref,
  patientId: 'B05_SYNTH_PATIENT',
  receiverId: 'Org2MSP',
  documentHash: hash,
  timestamp: time,
  storageConfirmed: true,
});

if (mode === 'writer') {
  try {
    await submit();
    process.exit(90);
  } catch (error) {
    assert.equal(
      error.message,
      'COORDINATOR_SUBMISSION_UNCONFIRMED'
    );
    assert.equal(submitted, 1);

    const owner = db.prepare(\`
      SELECT transaction_id
      FROM fabric_submission_ownership_txid_candidate_v3
      WHERE referral_id = ?
    \`).get(ref);

    assert.equal(owner?.transaction_id, txA);

    // Intentionally no db.close(): simulate abrupt exit
    // after SQLite ownership was committed.
    process.exit(73);
  }
}

if (mode === 'recovery') {
  const existing = db.prepare(\`
    SELECT transaction_id, owner
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id = ?
  \`).get(ref);

  assert.equal(existing?.transaction_id, txA);

  let rejected = false;

  try {
    await submit();
  } catch {
    rejected = true;
  }

  assert.equal(rejected, true);
  assert.equal(submitted, 0);

  const after = db.prepare(\`
    SELECT transaction_id, owner
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id = ?
  \`).get(ref);

  assert.deepEqual(after, existing);

  const registry = db.prepare(\`
    SELECT status, fabric_transaction_id
    FROM referral_registry
    WHERE referral_id = ?
  \`).get(ref);

  assert.equal(registry.status, 'pending_ledger');
  assert.equal(registry.fabric_transaction_id, null);

  console.log(JSON.stringify({
    recovered: true,
    duplicateRejected: rejected,
    resubmissions: submitted,
    sameTxId: after.transaction_id === txA,
  }));

  db.close();
}
`;

function runWorker(mode, path) {
  return spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      workerSource,
      mode,
      path,
      coordinatorUrl,
      REF,
      HASH,
      TX_A,
      TX_B,
      TIME,
    ],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 10000,
    }
  );
}

test('B05 cross-process uncertain submission recovery', t => {
  const path = fixture(t);

  // Process A: durable ownership followed by uncertain submit.
  const writer = runWorker('writer', path);

  assert.equal(writer.error, undefined);
  assert.equal(
    writer.status,
    73,
    `WRITER_FAILURE: ${writer.stderr}`
  );

  // Process B: reopen and verify no resubmission.
  const recovery = runWorker('recovery', path);

  assert.equal(recovery.error, undefined);
  assert.equal(
    recovery.status,
    0,
    `RECOVERY_FAILURE: ${recovery.stderr}`
  );

  const output = JSON.parse(recovery.stdout.trim());

  assert.equal(output.recovered, true);
  assert.equal(output.duplicateRejected, true);
  assert.equal(output.resubmissions, 0);
  assert.equal(output.sameTxId, true);

  // Independent inspection after both child processes exit.
  const db = open(path);

  try {
    const registry = db.prepare(`
      SELECT status, fabric_transaction_id, document_hash
      FROM referral_registry
      WHERE referral_id = ?
    `).get(REF);

    assert.equal(registry.status, 'pending_ledger');
    assert.equal(registry.fabric_transaction_id, null);
    assert.equal(registry.document_hash, HASH);

    const admissions = db.prepare(`
      SELECT COUNT(*) AS n
      FROM fabric_submission_admission_candidate_v3
      WHERE referral_id = ?
    `).get(REF).n;

    const owners = db.prepare(`
      SELECT COUNT(*) AS n
      FROM fabric_submission_ownership_txid_candidate_v3
      WHERE referral_id = ?
    `).get(REF).n;

    assert.equal(admissions, 1);
    assert.equal(owners, 1);

    const savedOwner = db.prepare(`
      SELECT transaction_id, document_hash, owner
      FROM fabric_submission_ownership_txid_candidate_v3
      WHERE referral_id = ?
    `).get(REF);

    assert.equal(savedOwner.transaction_id, TX_A);
    assert.equal(savedOwner.document_hash, HASH);
    assert.equal(savedOwner.owner, 'legacy');

    const integrity = db.pragma('integrity_check', {
      simple: true,
    });

    const foreignKeys = db.pragma('foreign_key_check');

    assert.equal(integrity, 'ok');
    assert.deepEqual(foreignKeys, []);

  } finally {
    db.close();
  }
});
