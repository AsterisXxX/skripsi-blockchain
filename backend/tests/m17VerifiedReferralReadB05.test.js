import test, { mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import { webcrypto } from 'node:crypto';
import Database from 'better-sqlite3';
import express from 'express';

// Synthetic read-only acceptance fixture.
// No application DB, real Fabric Gateway, or real MinIO.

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
    sender_institution_id TEXT NOT NULL,
    receiver_institution_id TEXT NOT NULL,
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
    ('org2', 'approved', 0, 1),
    ('org3', 'approved', 0, 1);

  INSERT INTO departments VALUES
    ('poli_umum_org2', 'org2', 'active'),
    ('poli_saraf_org2', 'org2', 'active'),
    ('poli_umum_org3', 'org3', 'active');

  INSERT INTO users VALUES
    ('doctor-umum', 'org2', 'active'),
    ('doctor-saraf', 'org2', 'active'),
    ('doctor-org3', 'org3', 'active');

  INSERT INTO role_assignments VALUES
    ('doctor-umum', 'referral_receiver', NULL),
    ('doctor-saraf', 'referral_receiver', NULL),
    ('doctor-org3', 'referral_receiver', NULL);

  INSERT INTO user_department_assignments VALUES
    ('doctor-umum', 'poli_umum_org2', NULL),
    ('doctor-saraf', 'poli_saraf_org2', NULL),
    ('doctor-org3', 'poli_umum_org3', NULL);
`);

const objects = new Map();
const ledgerRecords = new Map();

let minioReads = 0;
let fabricReads = 0;
let fabricWrites = 0;

let identity = {
  userId: 'doctor-umum',
  role: 'org2',
  institutionId: 'org2',
  institution: 'Org2MSP',
};

const root = new URL('../src/', import.meta.url);

const minioClient = {
  async statObject() {
    throw new Error('UNEXPECTED_STAT');
  },

  async putObject() {
    throw new Error('UNEXPECTED_STORAGE_WRITE');
  },

  async getObject(_bucket, key) {
    minioReads++;

    const data = objects.get(key);

    if (!data) {
      throw Object.assign(
        new Error('Synthetic object missing'),
        { code: 'NoSuchKey' }
      );
    }

    return Readable.from([data]);
  },
};

mock.module(new URL('config/database.js', root), {
  defaultExport: db,
});

mock.module(new URL('config/minio.js', root), {
  namedExports: {
    minioClient,
    BUCKET: 'synthetic-b05-verified-only',
    checkMinio: async () => true,
  },
});

mock.module(new URL('services/fabricService.js', root), {
  namedExports: {
    async createReferralOnFabric() {
      fabricWrites++;
      throw new Error('UNEXPECTED_FABRIC_WRITE');
    },

    async getReferralFromFabric(id) {
      fabricReads++;

      const record = ledgerRecords.get(id);

      if (!record) {
        throw new Error('SYNTHETIC_LEDGER_NOT_FOUND');
      }

      return record;
    },
  },
});

// Prevent any real Gateway or journal integration.
mock.module(
  new URL('services/fabricJournalGatewayFactoryV3.js', root),
  {
    namedExports: {
      async createJournalGatewayV3() {
        throw new Error('UNEXPECTED_REAL_GATEWAY');
      },
    },
  }
);

mock.module(
  new URL('services/fabricJournalGatewayAdapterV3.js', root),
  {
    namedExports: {
      async executeFabricJournalGatewayV3() {
        throw new Error('UNEXPECTED_JOURNAL_ADAPTER');
      },
    },
  }
);

mock.module(
  new URL('services/fabricOfflineContractProviderCandidateV3.js', root),
  {
    namedExports: {
      createOfflineFabricContractCandidateV3() {
        throw new Error('UNEXPECTED_OFFLINE_SUBMISSION');
      },
    },
  }
);

// Test-only authenticated identity.
mock.module(new URL('middleware/auth.js', root), {
  namedExports: {
    requireRole(role) {
      return [
        (req, _res, next) => {
          req.user = { ...identity };
          next();
        },
        (req, res, next) => {
          if (req.user.role !== role) {
            return res.status(403).json({
              status: 'forbidden',
            });
          }
          next();
        },
      ];
    },
  },
});

const envKeys = [
  'NEXUSMED_REFERRAL_WRITE_MODE',
  'NEXUSMED_FABRIC_JOURNAL_MODE',
  'NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED',
  'NEXUSMED_M17_STAGING_GATEWAY_ENABLED',
];

const oldEnv = Object.fromEntries(
  envKeys.map(key => [key, process.env[key]])
);

process.env.NEXUSMED_REFERRAL_WRITE_MODE = 'legacy';
process.env.NEXUSMED_FABRIC_JOURNAL_MODE = 'disabled';
process.env.NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED = 'false';
process.env.NEXUSMED_M17_STAGING_GATEWAY_ENABLED = 'false';

const { default: router } = await import(
  '../src/routes/referralRoutes.js'
);

const app = express();
app.use(express.json());
app.use('/api', router);

const server = await new Promise((resolve, reject) => {
  const listener = app.listen(0, '127.0.0.1');
  listener.once('listening', () => resolve(listener));
  listener.once('error', reject);
});

const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });

  db.close();

  for (const [key, value] of Object.entries(oldEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const ciphertext = Buffer.from(
  'B05_SYNTHETIC_VERIFIED_CIPHERTEXT'
);

const hash = createHash('sha256')
  .update(ciphertext)
  .digest('hex');

const payload = {
  version: 1,
  algorithm: 'AES-256-GCM + ECDH-P256 + HKDF-SHA256',
  ciphertext: ciphertext.toString('base64'),
  documentHash: hash,
  iv: 'synthetic-iv',
  wrappedKey: 'synthetic-wrapped-key',
  wrapIv: 'synthetic-wrap-iv',
  salt: 'synthetic-salt',
  ephemeralPublicKey: { kty: 'EC' },
};

// Explicitly synthetic committed records.
// This is NOT an implementation of ledger finality.
function seed(id, status = 'committed') {
  db.prepare(`
    INSERT INTO referral_registry (
      referral_id,
      sender_institution_id,
      receiver_institution_id,
      target_department_id,
      document_hash,
      status,
      fabric_transaction_id
    ) VALUES (?, 'org1', 'org2', 'poli_umum_org2', ?, ?, ?)
  `).run(
    id,
    hash,
    status,
    status === 'committed' ? 'a'.repeat(64) : null
  );

  objects.set(
    `referrals/${id}.json`,
    Buffer.from(JSON.stringify({
      referralId: id,
      payload: structuredClone(payload),
    }))
  );

  ledgerRecords.set(id, {
    referralId: id,
    recordHash: hash,
  });
}

function setReceiver(
  userId = 'doctor-umum',
  institutionId = 'org2'
) {
  identity = {
    userId,
    role: 'org2',
    institutionId,
    institution: institutionId === 'org2'
      ? 'Org2MSP'
      : 'Org3MSP',
  };
}

async function verified(id) {
  const response = await fetch(
    `${base}/api/referrals/${encodeURIComponent(id)}/verified`
  );

  return {
    code: response.status,
    body: await response.json(),
  };
}

function assertNoReads(beforeMinio, beforeFabric) {
  assert.equal(minioReads, beforeMinio);
  assert.equal(fabricReads, beforeFabric);
}

test('B05 verified GET security acceptance', async t => {
  await t.test('V01 authorized receiver verified', async () => {
    const id = 'B05_VERIFY_001';
    seed(id);
    setReceiver();

    const result = await verified(id);

    assert.equal(result.code, 200, JSON.stringify(result));
    assert.equal(result.body.status, 'integrity_verified');
    assert.equal(result.body.verified, true);
    assert.equal(result.body.calculatedHash, hash);
    assert.equal(result.body.ledgerHash, hash);
    assert.equal(result.body.payload.documentHash, hash);
  });

  await t.test('V02 wrong department blocked', async () => {
    const id = 'B05_VERIFY_002';
    seed(id);
    setReceiver('doctor-saraf');

    const m = minioReads;
    const f = fabricReads;

    const result = await verified(id);

    assert.equal(result.code, 403);
    assertNoReads(m, f);
  });

  await t.test('V03 wrong institution blocked', async () => {
    const id = 'B05_VERIFY_003';
    seed(id);
    setReceiver('doctor-org3', 'org3');

    const m = minioReads;
    const f = fabricReads;

    const result = await verified(id);

    assert.equal(result.code, 403);
    assertNoReads(m, f);
  });

  await t.test('V04 revoked department blocked', async () => {
    const id = 'B05_VERIFY_004';
    seed(id);
    setReceiver();

    db.prepare(`
      UPDATE user_department_assignments
      SET revoked_at = CURRENT_TIMESTAMP
      WHERE user_id = 'doctor-umum'
    `).run();

    try {
      const m = minioReads;
      const f = fabricReads;

      const result = await verified(id);

      assert.equal(result.code, 403);
      assertNoReads(m, f);
    } finally {
      db.prepare(`
        UPDATE user_department_assignments
        SET revoked_at = NULL
        WHERE user_id = 'doctor-umum'
      `).run();
    }
  });

  await t.test('V05 pending referral blocked', async () => {
    const id = 'B05_VERIFY_005';
    seed(id, 'pending_ledger');
    setReceiver();

    const m = minioReads;
    const f = fabricReads;

    const result = await verified(id);

    assert.equal(result.code, 409);
    assertNoReads(m, f);
  });

  await t.test('V06 tampered ciphertext rejected', async () => {
    const id = 'B05_VERIFY_006';
    seed(id);
    setReceiver();

    const document = JSON.parse(
      objects.get(`referrals/${id}.json`).toString('utf8')
    );

    document.payload.ciphertext = Buffer.from(
      'TAMPERED_B05_CIPHERTEXT'
    ).toString('base64');

    objects.set(
      `referrals/${id}.json`,
      Buffer.from(JSON.stringify(document))
    );

    const result = await verified(id);

    assert.equal(result.code, 409, JSON.stringify(result));
    assert.equal(result.body.status, 'integrity_failed');
    assert.equal(result.body.verified, false);
  });

  await t.test('V07 ledger hash mismatch rejected', async () => {
    const id = 'B05_VERIFY_007';
    seed(id);
    setReceiver();

    ledgerRecords.set(id, {
      referralId: id,
      recordHash: 'f'.repeat(64),
    });

    const result = await verified(id);

    assert.equal(result.code, 409, JSON.stringify(result));
    assert.equal(result.body.status, 'integrity_failed');
    assert.equal(result.body.verified, false);
  });

  await t.test('V08 missing registry blocked', async () => {
    const id = 'B05_VERIFY_008';
    setReceiver();

    objects.set(
      `referrals/${id}.json`,
      Buffer.from(JSON.stringify({
        referralId: id,
        payload,
      }))
    );

    const m = minioReads;
    const f = fabricReads;

    const result = await verified(id);

    assert.equal(result.code, 404);
    assertNoReads(m, f);
  });


  await t.test('V09 missing MinIO object rejected', async () => {
    const id = 'B05_VERIFY_009';
    seed(id);
    setReceiver();

    objects.delete(`referrals/${id}.json`);

    const result = await verified(id);

    assert.equal(result.code, 404);
    assert.equal(result.body.status, 'not_found');
    assert.notEqual(result.body.verified, true);
  });

  await t.test('V10 invalid MinIO document rejected', async () => {
    const id = 'B05_VERIFY_010';
    seed(id);
    setReceiver();

    objects.set(
      `referrals/${id}.json`,
      Buffer.from(JSON.stringify({
        referralId: 'DIFFERENT_REFERRAL',
        payload: structuredClone(payload),
      }))
    );

    const result = await verified(id);

    assert.equal(result.code, 422);
    assert.equal(result.body.status, 'invalid_document');
    assert.notEqual(result.body.verified, true);
  });

  await t.test('V11 Fabric lookup unavailable fails closed', async () => {
    const id = 'B05_VERIFY_011';
    seed(id);
    setReceiver();

    ledgerRecords.delete(id);

    const result = await verified(id);

    assert.equal(result.code, 503);
    assert.equal(result.body.status, 'ledger_unavailable');
    assert.notEqual(result.body.verified, true);
  });

  await t.test('V12 wrong ledger referral ID rejected', async () => {
    const id = 'B05_VERIFY_012';
    seed(id);
    setReceiver();

    ledgerRecords.set(id, {
      referralId: 'ANOTHER_REFERRAL',
      recordHash: hash,
    });

    const result = await verified(id);

    assert.equal(result.code, 409);
    assert.equal(result.body.status, 'integrity_failed');
    assert.equal(result.body.verified, false);
  });

  await t.test('V13 mismatched envelope hash rejected', async () => {
    const id = 'B05_VERIFY_013';
    seed(id);
    setReceiver();

    const key = `referrals/${id}.json`;
    const document = JSON.parse(objects.get(key).toString('utf8'));

    document.payload.documentHash = 'e'.repeat(64);

    objects.set(
      key,
      Buffer.from(JSON.stringify(document))
    );

    const result = await verified(id);

    assert.equal(result.code, 409);
    assert.equal(result.body.status, 'integrity_failed');
    assert.equal(result.body.verified, false);
  });

  await t.test('V14 mismatched SQLite registry hash rejected', async () => {
    const id = 'B05_VERIFY_014';
    seed(id);
    setReceiver();

    db.prepare(`
      UPDATE referral_registry
      SET document_hash = ?
      WHERE referral_id = ?
    `).run('d'.repeat(64), id);

    const result = await verified(id);

    assert.equal(result.code, 409);
    assert.equal(result.body.status, 'integrity_failed');
    assert.equal(result.body.verified, false);
  });

  await t.test('V15 sender role denied before storage access', async () => {
    const id = 'B05_VERIFY_015';
    seed(id);
    setReceiver();

    const previous = { ...identity };
    const m = minioReads;
    const f = fabricReads;

    try {
      identity.role = 'org1';

      const result = await verified(id);

      assert.equal(result.code, 403);
      assertNoReads(m, f);
    } finally {
      identity = previous;
    }
  });


  await t.test(
    'V16 real E2EE V2 decrypts actual verified HTTP response',
    async () => {
      // Isolated browser storage: no operational IndexedDB.
      const frontendRequire = createRequire(
        new URL('../../frontend/package.json', import.meta.url)
      );
      frontendRequire('fake-indexeddb/auto');

      const { encryptFHIRV2 } = await import(
        '../../frontend/src/services/cryptoServiceV2.js'
      );
      const { saveInstitutionKey } = await import(
        '../../frontend/src/services/institutionKeyStorage.js'
      );
      const { decryptVerifiedReferral } = await import(
        '../../frontend/src/services/decryptVerifiedReferral.js'
      );

      const id = 'B05_VERIFY_016';
      setReceiver();
      seed(id);

      const user = {
        userId: 'doctor-umum',
        role: 'org2',
        institutionId: 'org2',
      };

      const fhir = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{
          resource: {
            resourceType: 'Patient',
            id: 'IC05_SYNTHETIC_PATIENT',
          },
        }, {
          resource: {
            resourceType: 'ServiceRequest',
            id: 'IC05_SYNTHETIC_REFERRAL',
          },
        }],
      };

      const keys = await webcrypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        ['deriveBits']
      );

      const jwk = await webcrypto.subtle.exportKey(
        'jwk',
        keys.publicKey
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
        keyId: 'IC05_SYNTHETIC_KEY',
        version: 1,
        fingerprint,
      };

      const encrypted = await encryptFHIRV2(
        fhir,
        jwk,
        receiverKey
      );

      assert.equal(encrypted.version, 2);
      assert.equal(keys.privateKey.extractable, false);

      // B05 seed creates the authorized synthetic referral.
      // Replace its V1 fixture with the real V2 ciphertext.
      db.prepare(`
        UPDATE referral_registry
        SET document_hash = ?
        WHERE referral_id = ?
      `).run(encrypted.documentHash, id);

      objects.set(
        `referrals/${id}.json`,
        Buffer.from(JSON.stringify({
          referralId: id,
          payload: encrypted,
        }))
      );

      ledgerRecords.set(id, {
        referralId: id,
        recordHash: encrypted.documentHash,
      });

      await saveInstitutionKey(
        user,
        receiverKey.keyId,
        keys
      );

      const writesBefore = fabricWrites;
      const minioBefore = minioReads;
      const fabricBefore = fabricReads;

      // Real HTTP request to the actual application route,
      // backed only by synthetic storage and ledger mocks.
      const response = await verified(id);

      assert.equal(response.code, 200);
      assert.equal(
        response.body.status,
        'integrity_verified'
      );
      assert.equal(response.body.verified, true);
      assert.equal(response.body.ledgerHash, encrypted.documentHash);
      assert.equal(
        response.body.calculatedHash,
        encrypted.documentHash
      );
      assert.deepEqual(response.body.payload, encrypted);

      assert.equal(minioReads, minioBefore + 1);
      assert.equal(fabricReads, fabricBefore + 1);
      assert.equal(fabricWrites, writesBefore);

      // Consume the actual HTTP response, not a hand-built
      // integrity_verified object.
      const decrypted = await decryptVerifiedReferral(
        user,
        response.body
      );

      assert.deepEqual(decrypted, fhir);

      console.log('IC05_REAL_HTTP_VERIFIED_READ=PASS');
      console.log('IC05_SAME_V2_CIPHERTEXT=PASS');
      console.log('IC05_ORG2_DECRYPT_DISPATCH=PASS');
      console.log('IC05_SYNTHETIC_LEDGER_ONLY=YES');
      console.log('IC05_REAL_FABRIC_SUBMIT=NO');
    }
  );

  assert.equal(fabricWrites, 0);
});
