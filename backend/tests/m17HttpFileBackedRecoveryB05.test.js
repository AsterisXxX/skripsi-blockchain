import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const REF = 'B05_HTTP_RESTART_SYNTH_001';

const worker = new URL(
  './m17HttpFileBackedWorkerB05.fixture.js',
  import.meta.url
);

function runWorker(mode, path) {
  return spawnSync(
    process.execPath,
    [
      '--experimental-test-module-mocks',
      worker.pathname,
    ],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 15000,
      env: {
        ...process.env,
        B05_HTTP_WORKER_MODE: mode,
        B05_HTTP_WORKER_DB: path,
        NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED: 'false',
        NEXUSMED_M17_STAGING_GATEWAY_ENABLED: 'false',
      },
    }
  );
}

test('B05 HTTP file-backed recovery after writer exit', t => {
  const dir = mkdtempSync(
    join(tmpdir(), 'nexusmed-b05-http-recovery-')
  );

  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const path = join(dir, 'synthetic.sqlite');

  // Process A: actual HTTP POST and uncertain synthetic submit.
  const writer = runWorker('writer', path);

  assert.equal(
    writer.error,
    undefined,
    String(writer.error)
  );

  assert.equal(
    writer.status,
    73,
    `WRITER_FAILURE:
${writer.stdout}
${writer.stderr}`
  );

  assert.match(
    writer.stdout,
    /B05_HTTP_WRITER_DURABLE=PASS/
  );

  // Process B: independent HTTP router, same SQLite database.
  const recovery = runWorker('recovery', path);

  assert.equal(
    recovery.error,
    undefined,
    String(recovery.error)
  );

  assert.equal(
    recovery.status,
    0,
    `RECOVERY_FAILURE:
${recovery.stdout}
${recovery.stderr}`
  );

  assert.match(
    recovery.stdout,
    /B05_HTTP_RECOVERY=PASS/
  );

  // Parent: independently verify on-disk state.
  const db = new Database(path, {
    readonly: true,
    fileMustExist: true,
  });

  try {
    db.pragma('foreign_keys = ON');

    const registry = db.prepare(`
      SELECT status, document_hash, fabric_transaction_id
      FROM referral_registry
      WHERE referral_id = ?
    `).get(REF);

    assert.ok(registry);
    assert.equal(registry.status, 'pending_ledger');
    assert.equal(registry.fabric_transaction_id, null);

    const admission = db.prepare(`
      SELECT document_hash
      FROM fabric_submission_admission_candidate_v3
      WHERE referral_id = ?
    `).get(REF);

    assert.ok(admission);
    assert.equal(admission.document_hash, registry.document_hash);

    const ownership = db.prepare(`
      SELECT transaction_id, document_hash
      FROM fabric_submission_ownership_txid_candidate_v3
      WHERE referral_id = ?
    `).get(REF);

    assert.ok(ownership);
    assert.match(ownership.transaction_id, /^[a-f0-9]{64}$/);
    assert.equal(ownership.document_hash, registry.document_hash);

    assert.equal(
      db.pragma('integrity_check', { simple: true }),
      'ok'
    );

    assert.deepEqual(
      db.pragma('foreign_key_check'),
      []
    );

  } finally {
    db.close();
  }
});
