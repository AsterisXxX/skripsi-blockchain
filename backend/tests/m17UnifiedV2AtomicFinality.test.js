import { webcrypto } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  migrateSubmissionContextM17,
  persistSubmissionContextM17,
} from '../src/services/fabricSubmissionContextM17.js';
import { createRequire } from 'node:module';
import test, { mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import express from 'express';
import { migrateFabricSubmissionJournalV3 } from '../src/services/fabricSubmissionJournalMigrationV3.js';
import { migrateTxIdOwnershipCandidateV3 } from '../src/services/fabricSubmissionOwnershipTxIdCandidateV3.js';
import { migrateAdmissionCandidateV3 } from '../src/services/fabricAdmissionCandidateV3.js';

// No application database is imported or opened. Every row is synthetic.
const db = new Database(':memory:');
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE institutions (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    can_send INTEGER NOT NULL,
    can_receive INTEGER NOT NULL
  );
  CREATE TABLE departments (
    id TEXT PRIMARY KEY,
    institution_id TEXT NOT NULL,
    status TEXT NOT NULL,
    UNIQUE(institution_id, id)
  );
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    institution_id TEXT NOT NULL,
    status TEXT NOT NULL
  );
  CREATE TABLE role_assignments (
    user_id TEXT,
    role TEXT,
    revoked_at TEXT
  );
  CREATE TABLE user_department_assignments (
    user_id TEXT,
    department_id TEXT,
    revoked_at TEXT
  );
  CREATE TABLE referral_registry (
    referral_id TEXT PRIMARY KEY,
    sender_institution_id TEXT NOT NULL REFERENCES institutions(id),
    receiver_institution_id TEXT NOT NULL REFERENCES institutions(id),
    target_department_id TEXT NOT NULL,
    document_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    fabric_transaction_id TEXT,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (receiver_institution_id, target_department_id)
      REFERENCES departments(institution_id, id)
  );
  INSERT INTO institutions VALUES
    ('org1', 'approved', 1, 0),
    ('org2', 'approved', 0, 1);
  INSERT INTO departments VALUES ('poli_umum_org2','org2','active');
  INSERT INTO users VALUES
    ('synthetic-sender','org1','active'),
    ('synthetic-receiver','org2','active');
  INSERT INTO role_assignments VALUES
    ('synthetic-sender','referral_sender',NULL),
    ('synthetic-receiver','referral_receiver',NULL);
`);
migrateFabricSubmissionJournalV3(db);
migrateTxIdOwnershipCandidateV3(db);
migrateAdmissionCandidateV3(db);
migrateSubmissionContextM17(db);

const objects = new Map();
const ledgerRecords = new Map();
let unifiedFixture = null;
let activeFinalityEvidence = null;
let storageFailure = false;
let storageWrites = 0;
let fabricCalls = 0;
let identity = {
  userId: 'synthetic-sender', role: 'org1',
  institutionId: 'org1', institution: 'Org1MSP',
};

const minioClient = {
  async statObject(_bucket, key) {
    if (!objects.has(key)) {
      throw Object.assign(new Error('Not found'), { code: 'NoSuchKey' });
    }
    return { size: objects.get(key).length };
  },
  async putObject(_bucket, key, value) {
    storageWrites++;
    if (storageFailure) throw new Error('SYNTHETIC_STORAGE_FAILURE');
    objects.set(key, Buffer.from(value));
  },
  async getObject(_bucket, key) {
    const data = objects.get(key);
    if (!data) {
      throw Object.assign(
        new Error('SYNTHETIC_OBJECT_MISSING'),
        { code: 'NoSuchKey' }
      );
    }
    return Readable.from([data]);
  },
};

// Install mocks before importing the actual HTTP router.
const root = new URL('../src/', import.meta.url);
mock.module(new URL('config/database.js', root), { defaultExport: db });
mock.module(new URL('config/minio.js', root), {
  namedExports: {
    minioClient,
    BUCKET: 'isolated-b05-synthetic-only',
    checkMinio: async () => true,
  },
});
// B05_OFFLINE_CONTRACT_MOCK
// Synthetic contract only. No Fabric SDK, Gateway, or network.
let offlineCreated = 0;
let offlineSubmitted = 0;
let offlineSubmitFailure = false;

mock.module(
  new URL('services/fabricOfflineContractProviderCandidateV3.js', root),
  {
    namedExports: {
      createOfflineFabricContractCandidateV3({ referralId } = {}) {
        const stored = objects.get(
          `referrals/${referralId}.json`
        );

        assert.ok(stored, 'POST storage object required');

        const document = JSON.parse(stored.toString('utf8'));

        const context = persistSubmissionContextM17(db, {
          referralId,
          documentHash: document.payload.documentHash,
          patientId: 'FAB04G_SYNTH_PATIENT',
          timestamp: document.storedAt,
        });

        assert.equal(context.status, 'persisted');



        return {
          createTransaction(name) {
            assert.equal(name, 'CreateReferral');
            offlineCreated++;

            const txid = createHash('sha256')
              .update('B05_SYNTHETIC_TX:' + referralId)
              .digest('hex');

            return {
              getTransactionId() {
                return txid;
              },
              setEndorsingOrganizations(...organizations) {
                assert.deepEqual(organizations, [
                  'Org1MSP',
                  'Org2MSP',
                ]);
              },
              async submit(...args) {
                offlineSubmitted++;
                assert.equal(args[0], referralId);
                assert.equal(args[2], 'Org2MSP');

                if (offlineSubmitFailure) {
                  throw new Error('SYNTHETIC_SUBMISSION_UNCERTAIN');
                }
              },
            };
          },
        };
      },
    },
  }
);

mock.module(new URL('services/fabricService.js', root), {
  namedExports: {
    async createReferralOnFabric() {
      fabricCalls++;
      throw new Error('UNEXPECTED_REAL_FABRIC_SUBMISSION');
    },
    async getReferralFromFabric(id) {
      const record = ledgerRecords.get(id);
      if (!record) {
        throw new Error('SYNTHETIC_LEDGER_NOT_FOUND');
      }
      return record;
    },
  },
});
mock.module(new URL('services/fabricJournalGatewayFactoryV3.js', root), {
  namedExports: {
    async createJournalGatewayV3() {
      throw new Error('UNEXPECTED_REAL_GATEWAY');
    },
  },
});
mock.module(new URL('services/fabricJournalGatewayAdapterV3.js', root), {
  namedExports: {
    async executeFabricJournalGatewayV3() {
      throw new Error('UNEXPECTED_JOURNAL_GATEWAY');
    },
  },
});
mock.module(new URL('middleware/auth.js', root), {
  namedExports: {
    requireRole(role) {
      return [
        (req, _res, next) => { req.user = { ...identity }; next(); },
        (req, res, next) => {
          if (req.user.role !== role) {
            return res.status(403).json({ status: 'forbidden' });
          }
          next();
        },
      ];
    },
  },
});


// FAB04I: synthetic remote evidence only.
// Actual atomic SQLite finalizer is NOT mocked.
mock.module(
  new URL('services/fabricLiveReconciliationM17.js', root),
  {
    namedExports: {
      inspectLiveReconciliationM17: async () =>
        activeFinalityEvidence,
    },
  }
);

const previousEnv = Object.fromEntries(
  ['NEXUSMED_REFERRAL_WRITE_MODE',
   'NEXUSMED_FABRIC_JOURNAL_MODE',
   'NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED'].map(k => [k, process.env[k]])
);
process.env.NEXUSMED_REFERRAL_WRITE_MODE = 'v2_only';
process.env.NEXUSMED_FABRIC_JOURNAL_MODE = 'disabled';
process.env.NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED = 'false';

const { default: router } = await import('../src/routes/referralRoutes.js');
const { runTrustedReconciliationM17 } = await import(
  '../src/services/referralTrustedReconciliationRunnerM17.js'
);
const app = express();
app.use(express.json());
app.use('/api', router);
const server = await new Promise((resolve, reject) => {
  const instance = app.listen(0, '127.0.0.1');
  instance.once('listening', () => resolve(instance));
  instance.once('error', reject);
});
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
  db.close();
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const ciphertext = Buffer.from('SYNTHETIC_B05_CIPHERTEXT_ONLY');
const documentHash = createHash('sha256').update(ciphertext).digest('hex');
const requestBody = referralId => ({
  referralId,
  patientId: 'SYNTH_PATIENT_B05',
  targetDepartmentId: 'poli_umum_org2',
  payload: {
    version: 1,
    algorithm: 'AES-256-GCM + ECDH-P256 + HKDF-SHA256',
    ciphertext: ciphertext.toString('base64'),
    documentHash,
    iv: 'synthetic-iv',
    wrappedKey: 'synthetic-wrapped-key',
    wrapIv: 'synthetic-wrap-iv',
    salt: 'synthetic-salt',
    ephemeralPublicKey: { kty: 'EC' },
  },
});

async function post(referralId) {
  const response = await fetch(`${base}/api/referrals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(requestBody(referralId)),
  });
  return { code: response.status, body: await response.json() };
}
async function getStatus(referralId) {
  const response = await fetch(
    `${base}/api/referrals/${encodeURIComponent(referralId)}/status`
  );
  return { code: response.status, body: await response.json() };
}
const registry = id => db.prepare(
  'SELECT * FROM referral_registry WHERE referral_id = ?'
).get(id);
const count = (table, id) => db.prepare(
  `SELECT count(*) AS n FROM ${table} WHERE referral_id = ?`
).get(id).n;


test('FAB04G unified V2 encrypted HTTP POST remains pending', async () => {
  const id = 'FAB04G_SYNTH_001';

  // Only the in-memory test database is modified.
  db.exec(`
    CREATE TABLE IF NOT EXISTS institution_public_keys (
      key_id TEXT PRIMARY KEY,
      institution_id TEXT NOT NULL
        REFERENCES institutions(id),
      version INTEGER NOT NULL CHECK (version >= 1),
      public_key_jwk TEXT NOT NULL,
      fingerprint TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      retired_at TEXT,
      UNIQUE (institution_id, version)
    );
  `);

  // Org2 has an authorized receiver department.
  db.prepare(`
    INSERT INTO user_department_assignments (
      user_id, department_id, revoked_at
    ) VALUES (?, ?, NULL)
  `).run('synthetic-receiver', 'poli_umum_org2');

  const { encryptFHIRV2 } = await import(
    '../../frontend/src/services/cryptoServiceV2.js'
  );

  const keys = await webcrypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );

  const jwk = await webcrypto.subtle.exportKey(
    'jwk', keys.publicKey
  );

  const fingerprint = createHash('sha256')
    .update(Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x, 'base64url'),
      Buffer.from(jwk.y, 'base64url'),
    ]))
    .digest('hex');

  const receiverKey = {
    institutionId: 'org2',
    keyId: 'FAB04G_SYNTH_KEY',
    version: 1,
    fingerprint,
  };

  db.prepare(`
    INSERT INTO institution_public_keys (
      key_id, institution_id, version,
      public_key_jwk, fingerprint, status, retired_at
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
          id: 'FAB04G_SYNTH_PATIENT',
        },
      },
      {
        resource: {
          resourceType: 'ServiceRequest',
          id: 'FAB04G_SYNTH_REFERRAL',
        },
      },
    ],
  };

  const encrypted = await encryptFHIRV2(
    fhir, jwk, receiverKey
  );

  assert.equal(encrypted.version, 2);
  assert.equal(keys.privateKey.extractable, false);

  // Real application HTTP router; synthetic dependencies.
  const response = await fetch(`${base}/api/referrals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      referralId: id,
      patientId: 'FAB04G_SYNTH_PATIENT',
      targetDepartmentId: 'poli_umum_org2',
      payload: encrypted,
    }),
  });

  const body = await response.json();

  assert.equal(response.status, 202, JSON.stringify(body));
  assert.equal(body.status, 'pending_evidence');

  const row = registry(id);

  assert.equal(row?.status, 'pending_ledger');
  assert.equal(row?.document_hash, encrypted.documentHash);
  assert.equal(row?.fabric_transaction_id, null);

  assert.equal(
    count('fabric_submission_admission_candidate_v3', id),
    1
  );

  assert.equal(
    count('fabric_submission_ownership_txid_candidate_v3', id),
    1
  );

  const stored = objects.get(`referrals/${id}.json`);

  assert.ok(stored, 'Expected synthetic storage object');

  const document = JSON.parse(stored.toString('utf8'));

  assert.equal(document.referralId, id);
  assert.deepEqual(document.payload, encrypted);

  console.log('FAB04G_V2_HTTP_POST=PASS');
  console.log('FAB04G_SAME_CIPHERTEXT_STORED=PASS');
  console.log('FAB04G_DURABLE_PENDING=PASS');

  // A second POST cannot create another ownership claim.
  const before = offlineSubmitted;

  const duplicate = await fetch(`${base}/api/referrals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      referralId: id,
      patientId: 'FAB04G_SYNTH_PATIENT',
      targetDepartmentId: 'poli_umum_org2',
      payload: encrypted,
    }),
  });

  assert.equal(duplicate.status, 409);
  assert.equal(offlineSubmitted, before);

  console.log('FAB04G_DUPLICATE_BLOCKED=PASS');

  // Switch only the mocked authentication identity.
  identity = {
    userId: 'synthetic-receiver',
    role: 'org2',
    institutionId: 'org2',
    institution: 'Org2MSP',
  };

  try {
    const pendingResponse = await fetch(
      `${base}/api/referrals/${id}/verified`
    );

    // Pending must not produce a verified payload.
    assert.ok(
      [403, 404, 409, 423].includes(pendingResponse.status),
      `Unexpected pending response: ${pendingResponse.status}`
    );

    const pendingBody = await pendingResponse.json();

    assert.notEqual(
      pendingBody.status,
      'integrity_verified'
    );

    assert.notEqual(pendingBody.verified, true);

    console.log('FAB04G_PENDING_VERIFIED_DENIED=PASS');
  } finally {
    identity = {
      userId: 'synthetic-sender',
      role: 'org1',
      institutionId: 'org1',
      institution: 'Org1MSP',
    };
  }

  assert.equal(fabricCalls, 0);

  console.log('FAB04G_REAL_FABRIC_SUBMIT=NO');
  console.log('FAB04G_REAL_MINIO_WRITE=NO');
  unifiedFixture = {
    id, encrypted, fhir, keys, receiverKey
  };

  console.log('FAB04G_STAGING_DB_WRITE=NO');
});


test('FAB04H POST ciphertext verified and decrypted by Org2', async () => {
  assert.ok(unifiedFixture, 'FAB04G prerequisite missing');

  const { id, encrypted, fhir, keys, receiverKey } =
    unifiedFixture;

  // Read the TxID generated by the existing offline mock.
  // A TxID is NOT proof of ledger finality.
  const ownership = db.prepare(`
    SELECT transaction_id, document_hash, owner
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id = ?
  `).get(id);

  assert.ok(ownership);
  assert.equal(ownership.document_hash, encrypted.documentHash);
  assert.match(ownership.transaction_id, /^[a-f0-9]{64}$/);

  // Explicitly simulated ledger evidence.
  // NO Fabric transaction, network read, or trusted finalizer.
  ledgerRecords.set(id, {
    referralId: id,
    recordHash: encrypted.documentHash,
  });


  // Verify immutable context was created before ownership.
  const context = db.prepare(`
    SELECT document_hash, patient_id, submitted_timestamp
    FROM fabric_submission_context_m17
    WHERE referral_id = ?
  `).get(id);

  assert.ok(context);
  assert.equal(
    context.document_hash,
    encrypted.documentHash
  );
  assert.equal(
    context.patient_id,
    'FAB04G_SYNTH_PATIENT'
  );

  const stored = JSON.parse(
    objects.get(`referrals/${id}.json`).toString('utf8')
  );

  assert.equal(
    context.submitted_timestamp,
    stored.storedAt
  );

  console.log('FAB04I_PRECLAIM_CONTEXT=PASS');

  // The same synthetic ledger is used for verified GET.
  ledgerRecords.set(id, {
    referralId: id,
    recordHash: encrypted.documentHash,
  });

  // Legacy runtime identity is represented exclusively inside
  // this isolated test process, using an in-memory SQLite facade.
  // No real staging database path is opened.
  const legacyDbPath =
    '/home/nexus/nexusmed-m17/data/backend-home/' +
    '.local/share/nexusmed/test/auth-test.db';

  const isolatedFacade = new Proxy(db, {
    get(target, property) {
      if (property === 'name') return legacyDbPath;

      const value = Reflect.get(target, property, target);

      return typeof value === 'function'
        ? value.bind(target)
        : value;
    },
  });

  const finalizerEnv = {
    NODE_ENV: 'staging',
    WSL_DISTRO_NAME: 'NEXUSMED-M17',
    HOME: '/home/nexus/nexusmed-m17/data/backend-home',
    NEXUSMED_M17_STAGING_DATABASE_ENABLED: 'true',
    NEXUSMED_M17_STAGING_GATEWAY_ENABLED: 'true',
    NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED: 'false',
    NEXUSMED_FABRIC_JOURNAL_MODE: 'disabled',
  };

  const previous = Object.fromEntries(
    Object.keys(finalizerEnv).map(key => [
      key, process.env[key]
    ])
  );

  const { reconcileAndCommitLiveM17 } = await import(
    '../src/services/fabricLiveRegistryCommitM17.js'
  );

  // Exercise the actual finalizer with mocked remote evidence.
  // All SQLite operations still target the in-memory fixture.
  try {
    Object.assign(process.env, finalizerEnv);

    activeFinalityEvidence = null;

    const denied = await reconcileAndCommitLiveM17({
      db: isolatedFacade,
      referralId: id,
    });

    assert.equal(denied.status, 'pending_evidence');
    assert.equal(registry(id).status, 'pending_ledger');
    assert.equal(registry(id).fabric_transaction_id, null);

    console.log('FAB04I_NO_EVIDENCE_DENIED=PASS');

    // Negative evidence must never authorize atomic commit.
    for (const [caseName, changes] of [
      ['WRONG_HASH', { documentHash: 'f'.repeat(64) }],
      ['WRONG_TXID', { transactionId: 'e'.repeat(64) }],
      ['WRONG_OWNER', {
        owner: ownership.owner === 'legacy' ? 'journal' : 'legacy',
      }],
    ]) {
      activeFinalityEvidence = {
        status: 'evidence_verified',
        referralId: id,
        documentHash: encrypted.documentHash,
        transactionId: ownership.transaction_id,
        owner: ownership.owner,
        ...changes,
      };

      const deniedEvidence = await reconcileAndCommitLiveM17({
        db: isolatedFacade,
        referralId: id,
      });

      assert.equal(deniedEvidence.status, 'pending_evidence');
      assert.equal(registry(id).status, 'pending_ledger');
      assert.equal(registry(id).fabric_transaction_id, null);

      console.log(`FAB04J_${caseName}_DENIED=PASS`);
    }

    activeFinalityEvidence = {
      status: 'evidence_verified',
      referralId: id,
      documentHash: encrypted.documentHash,
      transactionId: ownership.transaction_id,
      owner: ownership.owner,
    };

    const committed = await reconcileAndCommitLiveM17({
      db: isolatedFacade,
      referralId: id,
    });

    assert.equal(
      committed.status,
      'committed',
      JSON.stringify(committed)
    );

    assert.equal(
      committed.transactionId,
      ownership.transaction_id
    );

    assert.equal(registry(id).status, 'committed');
    assert.equal(
      registry(id).fabric_transaction_id,
      ownership.transaction_id
    );

    console.log('FAB04I_ATOMIC_FINALIZER=PASS');

    // The original committed row cannot be committed twice.
    const replay = await reconcileAndCommitLiveM17({
      db: isolatedFacade,
      referralId: id,
    });

    assert.equal(replay.status, 'pending_evidence');
    assert.equal(registry(id).status, 'committed');

    console.log('FAB04I_DUPLICATE_COMMIT_DENIED=PASS');
  } finally {
    activeFinalityEvidence = null;

    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }

  console.log('FAB04I_REMOTE_EVIDENCE=MOCKED');
  console.log('FAB04I_REAL_FINALIZER=YES');
  console.log('FAB04I_REAL_FABRIC_SUBMIT=NO');

  // Real frontend key handling with fake IndexedDB.
  const frontendRequire = createRequire(
    new URL('../../frontend/package.json', import.meta.url)
  );

  frontendRequire('fake-indexeddb/auto');

  const { saveInstitutionKey } = await import(
    '../../frontend/src/services/institutionKeyStorage.js'
  );

  const { decryptVerifiedReferral } = await import(
    '../../frontend/src/services/decryptVerifiedReferral.js'
  );

  const user = {
    userId: 'synthetic-receiver',
    role: 'org2',
    institutionId: 'org2',
  };

  await saveInstitutionKey(user, receiverKey.keyId, keys);

  identity = {
    userId: 'synthetic-receiver',
    role: 'org2',
    institutionId: 'org2',
    institution: 'Org2MSP',
  };

  try {
    // The actual application HTTP route is used.
    const response = await fetch(
      `${base}/api/referrals/${id}/verified`
    );

    const body = await response.json();

    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.status, 'integrity_verified');
    assert.equal(body.verified, true);
    assert.equal(body.calculatedHash, encrypted.documentHash);
    assert.equal(body.ledgerHash, encrypted.documentHash);
    assert.deepEqual(body.payload, encrypted);

    console.log('FAB04H_REAL_HTTP_VERIFIED_GET=PASS');
    console.log('FAB04H_POST_TO_GET_CIPHERTEXT_MATCH=PASS');

    const decrypted = await decryptVerifiedReferral(
      user, body
    );

    assert.deepEqual(decrypted, fhir);

    console.log('FAB04H_ORG2_REAL_V2_DECRYPT=PASS');

    // A corrupted stored payload must fail verification.
    const key = `referrals/${id}.json`;
    const original = objects.get(key);

    try {
      const tampered = JSON.parse(original.toString('utf8'));
      tampered.payload.ciphertext =
        Buffer.from('FAB04H_TAMPERED').toString('base64');

      objects.set(key, Buffer.from(JSON.stringify(tampered)));

      const badResponse = await fetch(
        `${base}/api/referrals/${id}/verified`
      );

      const badBody = await badResponse.json();

      assert.notEqual(badResponse.status, 200);
      assert.notEqual(badBody.verified, true);

      console.log('FAB04H_TAMPER_DENIED=PASS');
    } finally {
      objects.set(key, original);
    }

    // Missing mock ledger evidence must fail closed.
    ledgerRecords.delete(id);

    const missingResponse = await fetch(
      `${base}/api/referrals/${id}/verified`
    );

    const missingBody = await missingResponse.json();

    assert.equal(missingResponse.status, 503);
    assert.equal(missingBody.status, 'ledger_unavailable');

    console.log('FAB04H_MISSING_LEDGER_DENIED=PASS');

    // Preserve a clear audit boundary.
    assert.equal(fabricCalls, 0);

    console.log('FAB04H_REAL_FABRIC_SUBMIT=NO');
    console.log('FAB04H_TRUSTED_FINALITY_TESTED=NO');
    console.log('FAB04H_STAGING_DATABASE_WRITE=NO');
    console.log('FAB04H_LIVE_MINIO_WRITE=NO');
  } finally {
    identity = {
      userId: 'synthetic-sender',
      role: 'org1',
      institutionId: 'org1',
      institution: 'Org1MSP',
    };
  }
});
