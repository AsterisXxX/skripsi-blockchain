import { webcrypto } from 'node:crypto';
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

const objects = new Map();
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
  async getObject() { throw new Error('UNEXPECTED_MINIO_READ'); },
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
    async getReferralFromFabric() {
      throw new Error('UNEXPECTED_FABRIC_READ');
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
  console.log('FAB04G_STAGING_DB_WRITE=NO');
});
