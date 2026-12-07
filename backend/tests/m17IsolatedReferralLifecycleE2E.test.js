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
process.env.NEXUSMED_REFERRAL_WRITE_MODE = 'legacy';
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

// Sequential subtests intentionally share one SQLite connection and HTTP router.
test('B05 isolated real-route POST/GET lifecycle', async t => {
  await t.test('E01–E03: submit creates durable pending, GET reads same state', async () => {
    const id = 'B05_SYNTH_001';
    const result = await post(id);
    assert.equal(result.code, 202, JSON.stringify(result));
    assert.equal(result.body.status, 'pending_evidence');
    assert.equal(registry(id)?.status, 'pending_ledger');
    assert.equal(registry(id)?.fabric_transaction_id, null);
    assert.equal(count('fabric_submission_admission_candidate_v3', id), 1);
    assert.equal(count('fabric_submission_ownership_txid_candidate_v3', id), 1);
    const status = await getStatus(id);
    assert.equal(status.code, 200, JSON.stringify(status));
    assert.equal(status.body.status, 'pending_ledger');
    assert.equal(status.body.referralId, id);
    assert.equal(status.body.transactionId, undefined);
    assert.equal(fabricCalls, 0);
    assert.equal(offlineCreated, 1);
    assert.equal(offlineSubmitted, 1);
  });

  await t.test('E04: receiver cannot inspect sender status', async () => {
    identity = {
      userId: 'synthetic-receiver', role: 'org2',
      institutionId: 'org2', institution: 'Org2MSP',
    };
    try {
      const status = await getStatus('B05_SYNTH_001');
      assert.equal(status.code, 403);
    } finally {
      identity = {
        userId: 'synthetic-sender', role: 'org1',
        institutionId: 'org1', institution: 'Org1MSP',
      };
    }
  });

  await t.test('E05: duplicate POST never creates new ownership', async () => {
    const before = count(
      'fabric_submission_ownership_txid_candidate_v3', 'B05_SYNTH_001'
    );
    const result = await post('B05_SYNTH_001');
    assert.equal(result.code, 409, JSON.stringify(result));
    assert.equal(count(
      'fabric_submission_ownership_txid_candidate_v3', 'B05_SYNTH_001'
    ), before);
    assert.equal(fabricCalls, 0);
    assert.equal(offlineCreated, 1);
    assert.equal(offlineSubmitted, 1);
  });

  await t.test('E06: trusted finality fails closed on isolated DB', async () => {
    const result = await runTrustedReconciliationM17({
      db, referralId: 'B05_SYNTH_001'
    });
    assert.equal(result.status, 'pending_evidence');
    assert.equal(result.allowFabricRetry, false);
    assert.equal(result.allowRegistryCommit, false);
    assert.equal(registry('B05_SYNTH_001')?.status, 'pending_ledger');
  });

  await t.test('E07: storage failure leaves pending_storage without TxID', async () => {
    storageFailure = true;
    try {
      const id = 'B05_SYNTH_002';
      const result = await post(id);
      assert.equal(result.code, 202, JSON.stringify(result));
      assert.equal(result.body.status, 'pending_storage');
      assert.equal(registry(id)?.status, 'pending_storage');
      assert.equal(count('fabric_submission_admission_candidate_v3', id), 1);
      assert.equal(count('fabric_submission_ownership_txid_candidate_v3', id), 0);
      const status = await getStatus(id);
      assert.equal(status.code, 200);
      assert.equal(status.body.status, 'pending_storage');
      assert.equal(fabricCalls, 0);
      assert.equal(offlineCreated, 1);
      assert.equal(offlineSubmitted, 1);
    } finally {
      storageFailure = false;
    }
  });
  await t.test('E08: uncertain submit preserves ownership', async () => {
    const id = 'B05_SYNTH_003';
    const beforeCreated = offlineCreated;
    const beforeSubmitted = offlineSubmitted;
    const beforeWrites = storageWrites;

    offlineSubmitFailure = true;

    try {
      const result = await post(id);

      assert.equal(result.code, 202, JSON.stringify(result));
      assert.equal(result.body.status, 'pending_review');
      assert.equal(result.body.allowFabricRetry, false);
      assert.equal(result.body.allowRegistryCommit, false);

      assert.equal(registry(id)?.status, 'pending_ledger');
      assert.equal(registry(id)?.fabric_transaction_id, null);

      assert.equal(count(
        'fabric_submission_admission_candidate_v3', id
      ), 1);

      assert.equal(count(
        'fabric_submission_ownership_txid_candidate_v3', id
      ), 1);

      assert.equal(offlineCreated, beforeCreated + 1);
      assert.equal(offlineSubmitted, beforeSubmitted + 1);
      assert.equal(storageWrites, beforeWrites + 1);
      assert.equal(fabricCalls, 0);

      const status = await getStatus(id);
      assert.equal(status.code, 200, JSON.stringify(status));
      assert.equal(status.body.status, 'pending_ledger');
      assert.equal(status.body.transactionId, undefined);

      const duplicate = await post(id);
      assert.equal(duplicate.code, 409, JSON.stringify(duplicate));

      assert.equal(count(
        'fabric_submission_ownership_txid_candidate_v3', id
      ), 1);

      assert.equal(offlineCreated, beforeCreated + 1);
      assert.equal(offlineSubmitted, beforeSubmitted + 1);
      assert.equal(storageWrites, beforeWrites + 1);

      const trusted = await runTrustedReconciliationM17({
        db, referralId: id
      });

      assert.equal(trusted.status, 'pending_evidence');
      assert.equal(trusted.allowFabricRetry, false);
      assert.equal(trusted.allowRegistryCommit, false);
      assert.equal(registry(id)?.status, 'pending_ledger');

    } finally {
      offlineSubmitFailure = false;
    }
  });

});
