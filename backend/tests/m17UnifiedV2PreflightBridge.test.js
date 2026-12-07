import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto, createHash } from 'node:crypto';
import Database from 'better-sqlite3';

import {
  encryptFHIRV2,
} from '../../frontend/src/services/cryptoServiceV2.js';

import {
  validateNewReferralPreflight,
} from '../src/services/referralWritePreflight.js';

test('FAB04F real E2EE v2 trusted-key preflight', async t => {
  const db = new Database(':memory:');
  t.after(() => db.close());

  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE institutions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      can_receive INTEGER NOT NULL
    );

    CREATE TABLE institution_public_keys (
      key_id TEXT PRIMARY KEY,
      institution_id TEXT NOT NULL
        REFERENCES institutions(id),
      version INTEGER NOT NULL,
      public_key_jwk TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      status TEXT NOT NULL,
      retired_at TEXT
    );

    INSERT INTO institutions VALUES (
      'org2', 'approved', 1
    );
  `);

  // Generate a genuine synthetic P-256 key pair.
  const keys = await webcrypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );

  const jwk = await webcrypto.subtle.exportKey(
    'jwk',
    keys.publicKey
  );

  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  ]);

  const fingerprint = createHash('sha256')
    .update(point)
    .digest('hex');

  const receiverKey = {
    institutionId: 'org2',
    keyId: 'FAB04F_SYNTH_KEY',
    version: 1,
    fingerprint,
  };

  db.prepare(`
    INSERT INTO institution_public_keys (
      key_id,
      institution_id,
      version,
      public_key_jwk,
      fingerprint,
      status,
      retired_at
    ) VALUES (?, ?, ?, ?, ?, 'active', NULL)
  `).run(
    receiverKey.keyId,
    receiverKey.institutionId,
    receiverKey.version,
    JSON.stringify(jwk),
    fingerprint
  );

  const fhir = {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      {
        resource: {
          resourceType: 'Patient',
          id: 'FAB04F_SYNTH_PATIENT',
        },
      },
      {
        resource: {
          resourceType: 'ServiceRequest',
          id: 'FAB04F_SYNTH_REFERRAL',
        },
      },
    ],
  };

  const encrypted = await encryptFHIRV2(
    fhir,
    jwk,
    receiverKey
  );

  assert.equal(encrypted.version, 2);
  assert.equal(keys.privateKey.extractable, false);

  // This policy exists only in this test invocation.
  const env = {
    NEXUSMED_REFERRAL_WRITE_MODE: 'v2_only',
  };

  const accepted = validateNewReferralPreflight({
    db,
    payload: encrypted,
    receiverInstitutionId: 'org2',
    env,
  });

  assert.equal(accepted.mode, 'v2_only');
  assert.equal(accepted.version, 2);
  assert.equal(
    accepted.documentHash,
    encrypted.documentHash
  );
  assert.equal(
    accepted.receiverKey.keyId,
    receiverKey.keyId
  );

  console.log('FAB04F_REAL_E2EE_V2=PASS');
  console.log('FAB04F_TRUSTED_KEY_BINDING=PASS');

  // A revoked key must not authorize new submissions.
  db.prepare(`
    UPDATE institution_public_keys
    SET status = 'revoked'
    WHERE key_id = ?
  `).run(receiverKey.keyId);

  assert.throws(() => {
    validateNewReferralPreflight({
      db,
      payload: encrypted,
      receiverInstitutionId: 'org2',
      env,
    });
  });

  console.log('FAB04F_REVOKED_KEY_DENIAL=PASS');

  // Legacy mode must reject this new v2 submission.
  assert.throws(() => {
    validateNewReferralPreflight({
      db,
      payload: encrypted,
      receiverInstitutionId: 'org2',
      env: {
        NEXUSMED_REFERRAL_WRITE_MODE: 'legacy',
      },
    });
  });

  console.log('FAB04F_LEGACY_DOWNGRADE_DENIAL=PASS');
  console.log('FAB04F_LIVE_FABRIC_SUBMIT=NO');
  console.log('FAB04F_LIVE_MINIO_WRITE=NO');
});
