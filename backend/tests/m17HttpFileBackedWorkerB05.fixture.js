import test, { mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import express from 'express';
import { migrateFabricSubmissionJournalV3 } from '../src/services/fabricSubmissionJournalMigrationV3.js';
import { migrateTxIdOwnershipCandidateV3 } from '../src/services/fabricSubmissionOwnershipTxIdCandidateV3.js';
import { migrateAdmissionCandidateV3 } from '../src/services/fabricAdmissionCandidateV3.js';

// No application database is imported or opened. Every row is synthetic.
const mode = process.env.B05_HTTP_WORKER_MODE;
const databasePath = process.env.B05_HTTP_WORKER_DB;

if (!['writer', 'recovery'].includes(mode) || !databasePath) {
  throw new Error('B05_INVALID_WORKER_CONFIGURATION');
}

const db = new Database(databasePath);
db.pragma('foreign_keys = ON');
if (mode === 'writer') {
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
}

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


const id = 'B05_HTTP_RESTART_SYNTH_001';

async function closeServer() {
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
}

if (mode === 'writer') {
  offlineSubmitFailure = true;

  const result = await post(id);

  assert.equal(result.code, 202, JSON.stringify(result));
  assert.equal(result.body.status, 'pending_review');
  assert.equal(result.body.allowFabricRetry, false);
  assert.equal(result.body.allowRegistryCommit, false);

  assert.equal(registry(id)?.status, 'pending_ledger');
  assert.equal(registry(id)?.fabric_transaction_id, null);

  assert.equal(
    count('fabric_submission_admission_candidate_v3', id), 1
  );

  assert.equal(
    count('fabric_submission_ownership_txid_candidate_v3', id), 1
  );

  assert.equal(storageWrites, 1);
  assert.equal(offlineCreated, 1);
  assert.equal(offlineSubmitted, 1);
  assert.equal(fabricCalls, 0);

  console.log('B05_HTTP_WRITER_DURABLE=PASS');

  // Simulates abrupt termination after the HTTP response.
  // No server.close() and no db.close().
  process.exit(73);
}

if (mode === 'recovery') {
  const before = db.prepare(`
    SELECT transaction_id, owner, document_hash
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id = ?
  `).get(id);

  assert.ok(before);
  assert.match(before.transaction_id, /^[a-f0-9]{64}$/);

  const status = await getStatus(id);

  assert.equal(status.code, 200, JSON.stringify(status));
  assert.equal(status.body.status, 'pending_ledger');
  assert.equal(status.body.referralId, id);
  assert.equal(status.body.transactionId, undefined);

  // This process has a fresh, intentionally empty MinIO mock.
  // Registry uniqueness must still reject this duplicate
  // before any new storage write or Fabric transaction.
  const duplicate = await post(id);

  assert.equal(duplicate.code, 409, JSON.stringify(duplicate));

  const afterOwner = db.prepare(`
    SELECT transaction_id, owner, document_hash
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id = ?
  `).get(id);

  assert.deepEqual(afterOwner, before);

  assert.equal(
    count('fabric_submission_admission_candidate_v3', id), 1
  );

  assert.equal(
    count('fabric_submission_ownership_txid_candidate_v3', id), 1
  );

  assert.equal(registry(id)?.status, 'pending_ledger');
  assert.equal(registry(id)?.fabric_transaction_id, null);

  assert.equal(storageWrites, 0);
  assert.equal(offlineCreated, 0);
  assert.equal(offlineSubmitted, 0);
  assert.equal(fabricCalls, 0);

  console.log('B05_HTTP_RECOVERY=PASS');

  await closeServer();
  db.close();
}
