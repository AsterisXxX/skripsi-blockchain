import { afterEach } from "node:test";
import test, {
  before,
  beforeEach,
  after,
  mock,
} from "node:test";

import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { Readable } from "node:stream";
import Database from "better-sqlite3";
import express from "express";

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
  createAdmittedRegistryIntentCandidateV3 as realAdmit85A,
} from "../src/services/fabricRegistryAdmissionIntegrationCandidateV3.js";

import {
  createReferralIntent as realLegacyIntent85A,
} from "../src/services/referralRegistryService.js";
import {
  executeFabricJournalGatewayV3 as realJournalAdapter56B,
} from "../src/services/fabricJournalGatewayAdapterV3.js";

const db = new Database(":memory:");
db.pragma("foreign_keys = ON");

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
    UNIQUE (institution_id, id)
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
    FOREIGN KEY (
      receiver_institution_id,
      target_department_id
    ) REFERENCES departments(institution_id, id)
  );

  INSERT INTO institutions VALUES
    ('org1', 'approved', 1, 0),
    ('org2', 'approved', 0, 1);

  INSERT INTO departments VALUES
    ('poli_umum_org2', 'org2', 'active');
`);

db.exec(`
  INSERT INTO institutions VALUES
    ('org3', 'approved', 0, 1);

  INSERT INTO departments VALUES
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


db.exec(`
  CREATE TABLE institution_public_keys (
    key_id TEXT PRIMARY KEY,
    institution_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    public_key_jwk TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    status TEXT NOT NULL,
    retired_at TEXT
  );
`);

const objects = new Map();
const ledgerRecords = new Map();

// Migrations apply ONLY to the in-memory test DB.
migrateFabricSubmissionJournalV3(db);
migrateTxIdOwnershipCandidateV3(db);
migrateAdmissionCandidateV3(db);

let skipAdmission85A = false;
let unknownOutcome85A = false;

const calls85A = {
  created: 0,
  submitted: 0,
};

let storageFault = null;
let fabricFault = null;
let minioReads = 0;
let fabricReads = 0;
let identity = {
  userId: "synthetic-sender",
  role: "org1",
  institutionId: "org1",
  institution: "Org1MSP",
};

const minioClient = {
  async statObject(bucket, key) {
    if (!objects.has(key)) {
      throw Object.assign(new Error("Not found"), {
        code: "NoSuchKey",
      });
    }
    return { size: objects.get(key).length };
  },

  async putObject(bucket, key, buffer) {
    if (storageFault === "before_write") {
      throw new Error("Synthetic storage failure");
    }

    objects.set(key, Buffer.from(buffer));

    if (storageFault === "after_write") {
      throw new Error("Synthetic response lost");
    }
  },

  async getObject(bucket, key) {
    minioReads += 1;
    const object = objects.get(key);

    if (!object) {
      throw Object.assign(new Error("Not found"), {
        code: "NoSuchKey",
      });
    }

    return Readable.from([object]);
  },
};

async function createReferralOnFabric({
  referralId,
  documentHash,
}) {
  if (fabricFault === "submit_failure") {
    throw new Error("Synthetic Fabric failure");
  }

  ledgerRecords.set(referralId, {
    referralId,
    recordHash: documentHash,
  });

  return {
    status: "committed",
    referralId,
    documentHash,
    transactionId: "synthetic-tx-" + referralId,
  };
}

async function getReferralFromFabric(referralId) {
  fabricReads += 1;
  if (fabricFault === "read_failure") {
    throw new Error("Synthetic ledger read failure");
  }

  const result = ledgerRecords.get(referralId);

  if (!result) {
    throw new Error("Referral missing from ledger");
  }

  if (fabricFault === "hash_mismatch") {
    return {
      ...result,
      recordHash: "f".repeat(64),
    };
  }

  return result;
}

let journalAdapterCalls = 0;
let journalAdapterFault = false;

let useRealJournalAdapter56B = false;
let fakeJournalSubmitFailure56B = false;

const gatewayCalls56B = {
  factory: 0,
  created: 0,
  submitted: 0,
  disconnected: 0,
};

const TXID_56B = "b".repeat(64);

async function fakeJournalGatewayFactory56B() {
  gatewayCalls56B.factory++;

  return {
    async getNetwork(channel) {
      assert.equal(channel, "referralchannel");

      return {
        getContract(chaincode) {
          assert.equal(chaincode, "rujukan");

          return {
            createTransaction(method) {
              gatewayCalls56B.created++;
              assert.equal(method, "CreateReferral");

              return {
                setEndorsingOrganizations(...orgs) {
                  assert.deepEqual(
                    orgs,
                    ["Org1MSP", "Org2MSP"]
                  );
                },

                getTransactionId() {
                  return TXID_56B;
                },

                async submit(...args) {
                  gatewayCalls56B.submitted++;

                  const saved = db.prepare(`
                    SELECT transaction_id, status,
                           document_hash
                    FROM fabric_submission_journal_v3
                    WHERE referral_id = ?
                  `).get(args[0]);

                  assert.equal(
                    saved.transaction_id,
                    TXID_56B
                  );
                  assert.equal(saved.status, "prepared");
                  assert.equal(
                    saved.document_hash,
                    args[3]
                  );

                  if (fakeJournalSubmitFailure56B) {
                    throw new Error(
                      "SYNTHETIC_PRIVATE_PATIENT_056B"
                    );
                  }

                  return Buffer.from(
                    "synthetic-submit-response"
                  );
                },
              };
            },
          };
        },
      };
    },

    async disconnect() {
      gatewayCalls56B.disconnected++;
    },
  };
}

mock.module(
  new URL(
    "../src/services/fabricJournalGatewayAdapterV3.js",
    import.meta.url
  ),
  {
    namedExports: {
      async executeFabricJournalGatewayV3(input) {
        journalAdapterCalls++;

        if (useRealJournalAdapter56B) {
          return realJournalAdapter56B(input);
        }

        assert.equal(input.mode, "prepare_only");
        assert.equal(input.storageConfirmed, true);
        assert.equal(typeof input.gatewayFactory, "function");

        if (journalAdapterFault) {
          throw new Error("SYNTHETIC_SECRET_PATIENT_055");
        }

        // HTTP integration mock only.
        // This does not claim a durable journal or commit.
        return {
          path: "journal_candidate",
          status: "pending_evidence",
          allowRegistryCommit: false,
          allowFabricRetry: false,
        };
      },
    },
  }
);

mock.module(
  new URL(
    "../src/services/fabricJournalGatewayFactoryV3.js",
    import.meta.url
  ),
  {
    namedExports: {
      async createJournalGatewayV3() {
        if (!useRealJournalAdapter56B) {
          throw new Error("M15_GATEWAY_NOT_CONFIGURED");
        }

        return fakeJournalGatewayFactory56B();
      },
    },
  }
);

// M15 TEST-ONLY CONTRACT INJECTION.
// No real Fabric SDK or Gateway is imported.
mock.module(
  new URL(
    "../src/services/fabricOfflineContractProviderCandidateV3.js",
    import.meta.url
  ),
  {
    namedExports: {
      createOfflineFabricContractCandidateV3({
        referralId,
      }) {
        return {
          createTransaction(method) {
            assert.equal(method, "CreateReferral");
            calls85A.created++;

            return {
              setEndorsingOrganizations(...orgs) {
                assert.deepEqual(
                  orgs,
                  ["Org1MSP", "Org2MSP"]
                );
              },

              getTransactionId() {
                return createHash("sha256")
                  .update("M15-P2:" + referralId)
                  .digest("hex");
              },

              async submit(...args) {
                calls85A.submitted++;

                // Durable ownership MUST exist before
                // the external submit is attempted.
                const claim = db.prepare(`
                  SELECT transaction_id, document_hash
                  FROM fabric_submission_ownership_txid_candidate_v3
                  WHERE referral_id = ?
                `).get(args[0]);

                const expectedTxId = createHash("sha256")
                  .update("M15-P2:" + referralId)
                  .digest("hex");

                assert.ok(
                  claim,
                  "DURABLE_OWNERSHIP_MISSING"
                );

                assert.equal(
                  claim.transaction_id,
                  expectedTxId
                );

                assert.equal(
                  claim.document_hash,
                  args[3]
                );

                if (unknownOutcome85A) {
                  throw new Error(
                    "SYNTHETIC_SUBMISSION_UNKNOWN"
                  );
                }

                return Buffer.from(
                  "synthetic-submit-success"
                );
              },
            };
          },
        };
      },
    },
  }
);

// Test-only legacy writer simulation.
// Normal requests use the actual admission wrapper.
mock.module(
  new URL(
    "../src/services/fabricRegistryAdmissionIntegrationCandidateV3.js",
    import.meta.url
  ),
  {
    namedExports: {
      createAdmittedRegistryIntentCandidateV3(db, input) {
        if (skipAdmission85A) {
          return realLegacyIntent85A(db, input);
        }
        return realAdmit85A(db, input);
      },
    },
  }
);

// Mock dependencies BEFORE importing the actual route.
mock.module(
  new URL("../src/config/database.js", import.meta.url),
  { defaultExport: db },
);

mock.module(
  new URL("../src/config/minio.js", import.meta.url),
  {
    namedExports: {
      minioClient,
      BUCKET: "synthetic-referral-bucket",
      checkMinio: async () => true,
    },
  },
);

mock.module(
  new URL("../src/services/fabricService.js", import.meta.url),
  {
    namedExports: {
      createReferralOnFabric,
      getReferralFromFabric,
    },
  },
);

// Test-only authentication injection.
// Does NOT test real cookies or password verification.
mock.module(
  new URL("../src/middleware/auth.js", import.meta.url),
  {
    namedExports: {
      requireRole(role) {
        return [
          (req, res, next) => {
            req.user = { ...identity };
            next();
          },
          (req, res, next) => {
            if (req.user.role !== role) {
              return res.status(403).json({
                error: "Forbidden test identity",
              });
            }
            next();
          },
        ];
      },
    },
  },
);

let server;
let baseUrl;

before(async () => {
  const { default: router } = await import(
    "../src/routes/referralRoutesM15CandidateV3.js"
  );

  const app = express();
  app.use(express.json());
  app.use("/api", router);

  server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, "127.0.0.1");
    listener.once("listening", () => resolve(listener));
    listener.once("error", reject);
  });

  baseUrl =
    `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
  db.exec("SAVEPOINT m17_http_test_case");
  skipAdmission85A = false;
  unknownOutcome85A = false;
  calls85A.created = 0;
  calls85A.submitted = 0;
  db.prepare("DELETE FROM institution_public_keys").run();
  process.env.NEXUSMED_REFERRAL_WRITE_MODE = "legacy";
  delete process.env.NEXUSMED_FABRIC_JOURNAL_MODE;
  journalAdapterCalls = 0;
  journalAdapterFault = false;
  useRealJournalAdapter56B = false;
  fakeJournalSubmitFailure56B = false;

  for (const key of Object.keys(gatewayCalls56B)) {
    gatewayCalls56B[key] = 0;
  }
  db.prepare("DELETE FROM referral_registry").run();

  objects.clear();
  ledgerRecords.clear();

  storageFault = null;
  fabricFault = null;
  minioReads = 0;
  fabricReads = 0;

  db.prepare(`
    UPDATE user_department_assignments
    SET revoked_at = NULL
  `).run();

  db.prepare(`
    UPDATE role_assignments
    SET revoked_at = NULL
  `).run();

  identity = {
    userId: "synthetic-sender",
    role: "org1",
    institutionId: "org1",
    institution: "Org1MSP",
  };
});

after(async () => {
  if (server) {
    await new Promise((resolve, reject) => {
      server.close(error =>
        error ? reject(error) : resolve()
      );
    });
  }
  db.close();
});


// M17: isolate each integration test while preserving
// foreign keys and immutable submission records.
afterEach(() => {
  try {
    db.exec("ROLLBACK TO SAVEPOINT m17_http_test_case");
  } finally {
    db.exec("RELEASE SAVEPOINT m17_http_test_case");
  }
});

const ciphertext = Buffer.from(
  "synthetic-ciphertext-for-integration-test",
);

const hash = createHash("sha256")
  .update(ciphertext)
  .digest("hex");

function requestBody(overrides = {}) {
  return {
    referralId: "REF-POST-TEST",
    patientId: "SYNTH-PATIENT-001",
    targetDepartmentId: "poli_umum_org2",
    payload: {
      version: 1,
      algorithm:
        "AES-256-GCM + ECDH-P256 + HKDF-SHA256",
      ciphertext: ciphertext.toString("base64"),
      documentHash: hash,
      iv: "synthetic-iv",
      wrappedKey: "synthetic-wrapped-key",
      wrapIv: "synthetic-wrap-iv",
      salt: "synthetic-salt",
      ephemeralPublicKey: { kty: "EC" },
    },
    ...overrides,
  };
}

async function post(body = requestBody()) {
  const response = await fetch(
    `${baseUrl}/api/referrals`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );

  return {
    code: response.status,
    body: await response.json(),
  };
}

function registry() {
  return db.prepare(`
    SELECT *
    FROM referral_registry
    WHERE referral_id = 'REF-POST-TEST'
  `).get();
}

test("M17 contract: v1 POST persists evidence without premature commit", async () => {
  const result = await post();

  assert.equal(result.code, 202);
  assert.equal(result.body.status, "pending_evidence");
  assert.equal(result.body.allowFabricRetry, false);
  assert.equal(result.body.allowRegistryCommit, false);

  assert.equal(registry().status, "pending_ledger");
  assert.equal(registry().document_hash, hash);
  assert.equal(registry().fabric_transaction_id, null);
  assert.equal(objects.size, 1);

  const admission = db.prepare(`
    SELECT COUNT(*) AS total
    FROM fabric_submission_admission_candidate_v3
    WHERE referral_id = ?
  `).get("REF-POST-TEST");

  const ownership = db.prepare(`
    SELECT COUNT(*) AS total
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id = ?
  `).get("REF-POST-TEST");

  assert.equal(admission.total, 1);
  assert.equal(ownership.total, 1);
});

test("POST rejects invalid target department", async () => {
  const result = await post(requestBody({
    targetDepartmentId: "poli_tidak_ada",
  }));

  assert.equal(result.code, 409);
  assert.equal(registry(), undefined);
  assert.equal(objects.size, 0);
  assert.equal(ledgerRecords.size, 0);
});

test("POST rejects wrong sender institution", async () => {
  identity.institutionId = "org2";

  const result = await post();

  assert.equal(result.code, 403);
  assert.equal(registry(), undefined);
  assert.equal(objects.size, 0);
});

test("POST rejects wrong role", async () => {
  identity.role = "org2";

  const result = await post();

  assert.equal(result.code, 403);
  assert.equal(registry(), undefined);
});

test("POST rejects incorrect ciphertext hash", async () => {
  const payload = requestBody().payload;

  const result = await post(requestBody({
    payload: {
      ...payload,
      documentHash: "0".repeat(64),
    },
  }));

  assert.equal(result.code, 400);
  assert.equal(registry(), undefined);
});

test("POST handles MinIO failure before write", async () => {
  storageFault = "before_write";

  const result = await post();

  assert.equal(result.code, 202);
  assert.equal(result.body.status, "pending_storage");
  assert.equal(registry().status, "pending_storage");
  assert.equal(objects.size, 0);
  assert.equal(ledgerRecords.size, 0);
});

test("POST handles uncertain MinIO response", async () => {
  storageFault = "after_write";

  const result = await post();

  assert.equal(result.code, 202);
  assert.equal(result.body.status, "pending_storage");
  assert.equal(registry().status, "pending_storage");
  assert.equal(objects.size, 1);
  assert.equal(ledgerRecords.size, 0);
});

test("M17 POST defers Fabric submission and retains pending evidence", async () => {
  fabricFault = "submit_failure";

  const result = await post();

  assert.equal(result.code, 202);
  assert.equal(result.body.status, "pending_evidence");
  assert.equal(registry().status, "pending_ledger");
  assert.equal(objects.size, 1);
  assert.equal(ledgerRecords.size, 0);
    assert.equal(fabricReads, 0);
    assert.equal(registry().fabric_transaction_id, null);
});

test("M17 POST does not prematurely perform Fabric readback", async () => {
  fabricFault = "read_failure";

  const result = await post();

  assert.equal(result.code, 202);
  assert.equal(registry().status, "pending_ledger");
  assert.equal(ledgerRecords.size, 0);
    assert.equal(fabricReads, 0);
    assert.equal(registry().fabric_transaction_id, null);
});

test("M17 POST does not prematurely evaluate Fabric hash", async () => {
  fabricFault = "hash_mismatch";

  const result = await post();

  assert.equal(result.code, 202);
  assert.equal(registry().status, "pending_ledger");
  assert.equal(ledgerRecords.size, 0);
    assert.equal(fabricReads, 0);
    assert.equal(registry().fabric_transaction_id, null);
});

test("M17 POST duplicate ID cannot overwrite storage", async () => {
  const first = await post();
  const second = await post();

  assert.equal(first.code, 202);
  assert.equal(second.code, 409);
  assert.equal(objects.size, 1);
  assert.equal(ledgerRecords.size, 0);
    assert.equal(registry().fabric_transaction_id, null);
});


function useReceiver(userId = "doctor-umum", institutionId = "org2") {
  identity = {
    userId,
    role: "org2",
    institutionId,
    institution: institutionId === "org2"
      ? "Org2MSP"
      : "Org3MSP",
  };
}

async function getVerified(id = "REF-POST-TEST") {
  const response = await fetch(
    `${baseUrl}/api/referrals/${encodeURIComponent(id)}/verified`,
  );

  return {
    code: response.status,
    body: await response.json(),
  };
}


// TEST ONLY: prepare a synthetic committed fixture after
// HTTP has persisted admission and durable ownership.
// This does NOT prove real Fabric finality or reconciliation.
async function commitSyntheticGetFixture(
  referralId = "REF-POST-TEST"
) {
  const row = db.prepare(`
    SELECT referral_id, document_hash, status,
           fabric_transaction_id
    FROM referral_registry
    WHERE referral_id = ?
  `).get(referralId);

  assert.ok(row);
  assert.equal(row.status, "pending_ledger");
  assert.equal(row.fabric_transaction_id, null);

  const admission = db.prepare(`
    SELECT document_hash
    FROM fabric_submission_admission_candidate_v3
    WHERE referral_id = ?
  `).get(referralId);

  const ownership = db.prepare(`
    SELECT owner, transaction_id, document_hash
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id = ?
  `).get(referralId);

  assert.ok(admission);
  assert.ok(ownership);
  assert.equal(admission.document_hash, row.document_hash);
  assert.equal(ownership.document_hash, row.document_hash);
  assert.equal(ownership.owner, "legacy");

  const expectedTxId = createHash("sha256")
    .update("M15-P2:" + referralId)
    .digest("hex");

  assert.equal(ownership.transaction_id, expectedTxId);
  assert.equal(calls85A.submitted, 1);
  assert.equal(fabricReads, 0);
  assert.equal(ledgerRecords.has(referralId), false);

  const key = `referrals/${referralId}.json`;
  assert.equal(objects.has(key), true);

  // Synthetic ledger evidence in test memory only.
  // NOT trusted Fabric reconciliation.
  ledgerRecords.set(referralId, {
    referralId,
    recordHash: row.document_hash,
  });

  const { markLedgerCommitted } = await import(
    "../src/services/referralRegistryService.js"
  );

  markLedgerCommitted(
    db,
    referralId,
    ownership.transaction_id
  );

  const committed = db.prepare(`
    SELECT status, fabric_transaction_id
    FROM referral_registry
    WHERE referral_id = ?
  `).get(referralId);

  assert.equal(committed.status, "committed");
  assert.equal(
    committed.fabric_transaction_id,
    expectedTxId
  );
}

async function postAndCommitSyntheticGetFixture() {
  const result = await post();

  assert.equal(result.code, 202);
  assert.equal(result.body.status, "pending_evidence");
  assert.equal(result.body.allowRegistryCommit, false);

  await commitSyntheticGetFixture();
}

test("GET authorized doctor receives verified ciphertext", async () => {
  await postAndCommitSyntheticGetFixture();

  useReceiver();

  const result = await getVerified();

  assert.equal(result.code, 200);
  assert.equal(result.body.verified, true);
  assert.equal(result.body.calculatedHash, hash);
  assert.equal(result.body.payload.documentHash, hash);
  assert.equal(minioReads, 1);
  assert.equal(fabricReads, 1);
});

test("GET wrong department cannot reach MinIO or Fabric", async () => {
  await postAndCommitSyntheticGetFixture();

  useReceiver("doctor-saraf");
  const beforeMinio = minioReads;
  const beforeFabric = fabricReads;

  const result = await getVerified();

  assert.equal(result.code, 403);
  assert.equal(minioReads, beforeMinio);
  assert.equal(fabricReads, beforeFabric);
});

test("GET wrong institution cannot reach storage", async () => {
  await postAndCommitSyntheticGetFixture();

  useReceiver("doctor-org3", "org3");
  const beforeMinio = minioReads;

  const result = await getVerified();

  assert.equal(result.code, 403);
  assert.equal(minioReads, beforeMinio);
});

test("GET revoked department cannot reach storage", async () => {
  await postAndCommitSyntheticGetFixture();

  db.prepare(`
    UPDATE user_department_assignments
    SET revoked_at = CURRENT_TIMESTAMP
    WHERE user_id = 'doctor-umum'
  `).run();

  useReceiver();
  const beforeMinio = minioReads;

  const result = await getVerified();

  assert.equal(result.code, 403);
  assert.equal(minioReads, beforeMinio);
});

test("GET uncommitted referral is blocked", async () => {
  fabricFault = "submit_failure";

  assert.equal((await post()).code, 202);

  useReceiver();
  const beforeMinio = minioReads;

  const result = await getVerified();

  assert.equal(result.code, 409);
  assert.equal(minioReads, beforeMinio);
});

test("GET detects tampered ciphertext", async () => {
  await postAndCommitSyntheticGetFixture();

  const key = "referrals/REF-POST-TEST.json";
  const document = JSON.parse(
    objects.get(key).toString("utf8")
  );

  document.payload.ciphertext =
    Buffer.from("tampered-ciphertext").toString("base64");

  objects.set(
    key,
    Buffer.from(JSON.stringify(document)),
  );

  useReceiver();

  const result = await getVerified();

  assert.equal(result.code, 409);
  assert.equal(result.body.verified, false);
  assert.equal(result.body.status, "integrity_failed");
});

test("GET missing legacy registry fails closed", async () => {
  objects.set(
    "referrals/REF-POST-TEST.json",
    Buffer.from(JSON.stringify({
      referralId: "REF-POST-TEST",
      payload: requestBody().payload,
    })),
  );

  useReceiver();
  const beforeMinio = minioReads;

  const result = await getVerified();

  assert.equal(result.code, 404);
  assert.equal(minioReads, beforeMinio);
});


// === M15 REAL ROUTE V2 TESTS ===
// SQLite and storage are mocked by this existing HTTP harness.

async function makeV2HttpPayload() {
  const pair = await webcrypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const jwk = await webcrypto.subtle.exportKey(
    "jwk",
    pair.publicKey
  );

  const fingerprint = createHash("sha256")
    .update(Buffer.concat([
      Buffer.from([0x04]),
      Buffer.from(jwk.x, "base64url"),
      Buffer.from(jwk.y, "base64url"),
    ]))
    .digest("hex");

  db.prepare(`
    INSERT INTO institution_public_keys
      (key_id, institution_id, version,
       public_key_jwk, fingerprint, status, retired_at)
    VALUES (?, 'org2', 1, ?, ?, 'active', NULL)
  `).run(
    "synthetic-v2-http-key",
    JSON.stringify(jwk),
    fingerprint
  );

  const payload = {
    version: 2,
    algorithm: "AES-256-GCM + ECDH-P256 + HKDF-SHA256",
    receiverKey: {
      institutionId: "org2",
      keyId: "synthetic-v2-http-key",
      version: 1,
      fingerprint,
    },
    ciphertext: Buffer.alloc(32, 1).toString("base64"),
    iv: Buffer.alloc(12, 2).toString("base64"),
    wrappedKey: Buffer.alloc(48, 3).toString("base64"),
    wrapIv: Buffer.alloc(12, 4).toString("base64"),
    salt: Buffer.alloc(16, 5).toString("base64"),
    ephemeralPublicKey: jwk,
  };

  const {
    calculateReferralDocumentHash,
  } = await import(
    "../src/services/versionedReferralIntegrity.js"
  );

  payload.documentHash = calculateReferralDocumentHash({
    ...payload,
    documentHash: "0".repeat(64),
  });

  return payload;
}

function assertV2HttpNoWrites() {
  assert.equal(registry(), undefined);
  assert.equal(objects.size, 0);
  assert.equal(ledgerRecords.size, 0);
}

test("M15 POST v2: default legacy gate rejects before writes", async () => {
  const payload = await makeV2HttpPayload();

  const result = await post(requestBody({ payload }));

  assert.equal(result.code, 400);
  assertV2HttpNoWrites();
});

test("M17 contract: v2 POST persists evidence without premature commit", async () => {
  const payload = await makeV2HttpPayload();
  process.env.NEXUSMED_REFERRAL_WRITE_MODE = "v2_only";

  const result = await post(requestBody({ payload }));

  assert.equal(result.code, 202);
  assert.equal(result.body.status, "pending_evidence");
  assert.equal(result.body.allowRegistryCommit, false);
  assert.equal(result.body.allowFabricRetry, false);

  assert.equal(registry().document_hash, payload.documentHash);
  assert.equal(registry().status, "pending_ledger");
  assert.equal(registry().fabric_transaction_id, null);
  assert.equal(objects.size, 1);

  const ownership = db.prepare(`
    SELECT COUNT(*) AS total
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id = ?
  `).get("REF-POST-TEST");

  assert.equal(ownership.total, 1);
});

test("M15 POST v2: legacy downgrade rejected", async () => {
  process.env.NEXUSMED_REFERRAL_WRITE_MODE = "v2_only";

  const result = await post();

  assert.equal(result.code, 400);
  assertV2HttpNoWrites();
});

test("M15 POST v2: tampered ciphertext rejected before writes", async () => {
  const payload = await makeV2HttpPayload();
  process.env.NEXUSMED_REFERRAL_WRITE_MODE = "v2_only";

  payload.ciphertext = Buffer.alloc(32, 9).toString("base64");

  const result = await post(requestBody({ payload }));

  assert.equal(result.code, 400);
  assertV2HttpNoWrites();
});

test("M15 POST v2: forged key ID rejected before writes", async () => {
  const payload = await makeV2HttpPayload();
  process.env.NEXUSMED_REFERRAL_WRITE_MODE = "v2_only";

  payload.receiverKey.keyId = "forged-key-id";

  const {
    calculateReferralDocumentHash,
  } = await import(
    "../src/services/versionedReferralIntegrity.js"
  );

  payload.documentHash = calculateReferralDocumentHash(payload);

  const result = await post(requestBody({ payload }));

  assert.equal(result.code, 400);
  assertV2HttpNoWrites();
});

test("M15 POST v2: retired key rejected before writes", async () => {
  const payload = await makeV2HttpPayload();
  process.env.NEXUSMED_REFERRAL_WRITE_MODE = "v2_only";

  db.prepare(`
    UPDATE institution_public_keys
    SET status = 'retired',
        retired_at = '2026-11-17 12:00:00'
  `).run();

  const result = await post(requestBody({ payload }));

  assert.equal(result.code, 400);
  assertV2HttpNoWrites();
});

test("M15 POST v2: off-curve point rejected before writes", async () => {
  const payload = await makeV2HttpPayload();
  process.env.NEXUSMED_REFERRAL_WRITE_MODE = "v2_only";

  payload.ephemeralPublicKey = {
    kty: "EC",
    crv: "P-256",
    x: "A".repeat(43),
    y: "A".repeat(43),
  };

  const {
    calculateReferralDocumentHash,
  } = await import(
    "../src/services/versionedReferralIntegrity.js"
  );

  payload.documentHash = calculateReferralDocumentHash(payload);

  const result = await post(requestBody({ payload }));

  assert.equal(result.code, 400);
  assertV2HttpNoWrites();
});

test("M15 POST v2: registry fingerprint mismatch rejected", async () => {
  const payload = await makeV2HttpPayload();
  process.env.NEXUSMED_REFERRAL_WRITE_MODE = "v2_only";

  db.prepare(`
    UPDATE institution_public_keys SET fingerprint = ?
  `).run("b".repeat(64));

  payload.receiverKey.fingerprint = "b".repeat(64);

  const {
    calculateReferralDocumentHash,
  } = await import(
    "../src/services/versionedReferralIntegrity.js"
  );

  payload.documentHash = calculateReferralDocumentHash(payload);

  const result = await post(requestBody({ payload }));

  assert.equal(result.code, 400);
  assertV2HttpNoWrites();
});

test("M15 POST v2: invalid gate fails before writes", async () => {
  process.env.NEXUSMED_REFERRAL_WRITE_MODE = "invalid-mode";

  const result = await post();

  assert.equal(result.code, 503);
  assertV2HttpNoWrites();
});


// === M15 VERIFIED GET V2 TESTS ===

async function storeSyntheticV2ForGet() {
  const payload = await makeV2HttpPayload();

  process.env.NEXUSMED_REFERRAL_WRITE_MODE = "v2_only";

  const result = await post(requestBody({ payload }));

  assert.equal(result.code, 202);
  assert.equal(result.body.status, "pending_evidence");
  assert.equal(result.body.allowRegistryCommit, false);

  await commitSyntheticGetFixture();

  return payload;
}

function mutateStoredV2(mutator) {
  const key = "referrals/REF-POST-TEST.json";

  const document = JSON.parse(
    objects.get(key).toString("utf8")
  );

  mutator(document.payload);

  objects.set(
    key,
    Buffer.from(JSON.stringify(document))
  );
}

test("M15 GET v2: valid envelope verified", async () => {
  const payload = await storeSyntheticV2ForGet();

  useReceiver();

  const result = await getVerified();

  assert.equal(result.code, 200);
  assert.equal(result.body.status, "integrity_verified");
  assert.equal(result.body.verified, true);
  assert.equal(result.body.calculatedHash, payload.documentHash);
  assert.equal(result.body.ledgerHash, payload.documentHash);
  assert.equal(result.body.payload.version, 2);
});

test("M15 GET v2: retired key preserves historical verification", async () => {
  const payload = await storeSyntheticV2ForGet();

  db.prepare(`
    UPDATE institution_public_keys
    SET status = 'retired',
        retired_at = '2026-11-17 12:00:00'
  `).run();

  useReceiver();

  const result = await getVerified();

  assert.equal(result.code, 200);
  assert.equal(result.body.verified, true);
  assert.equal(result.body.calculatedHash, payload.documentHash);
});

test("M15 GET v2: wrapping metadata tampering rejected", async () => {
  await storeSyntheticV2ForGet();

  mutateStoredV2(payload => {
    payload.wrapIv =
      Buffer.alloc(12, 9).toString("base64");
  });

  useReceiver();

  const result = await getVerified();

  assert.equal(result.code, 409);
  assert.equal(result.body.status, "integrity_failed");
  assert.equal(result.body.verified, false);
});

test("M15 GET v2: receiver identity tampering rejected", async () => {
  await storeSyntheticV2ForGet();

  mutateStoredV2(payload => {
    payload.receiverKey.keyId = "forged-receiver-key";
  });

  useReceiver();

  const result = await getVerified();

  assert.equal(result.code, 409);
  assert.equal(result.body.status, "integrity_failed");
  assert.equal(result.body.verified, false);
});

test("M15 GET v2: recomputed forged hash still rejected", async () => {
  await storeSyntheticV2ForGet();

  const {
    calculateReferralDocumentHash,
  } = await import(
    "../src/services/versionedReferralIntegrity.js"
  );

  mutateStoredV2(payload => {
    payload.receiverKey.keyId = "forged-receiver-key";
    payload.documentHash =
      calculateReferralDocumentHash(payload);
  });

  useReceiver();

  const result = await getVerified();

  assert.equal(result.code, 409);
  assert.equal(result.body.status, "integrity_failed");
  assert.equal(result.body.verified, false);
});

test("M15 GET v2: wrong department blocked before storage", async () => {
  await storeSyntheticV2ForGet();

  useReceiver("doctor-saraf");

  const beforeMinio = minioReads;
  const beforeFabric = fabricReads;

  const result = await getVerified();

  assert.equal(result.code, 403);
  assert.equal(minioReads, beforeMinio);
  assert.equal(fabricReads, beforeFabric);
});


test("M15 journal Phase 1: missing schema blocks candidate submission", async () => {
  process.env.NEXUSMED_FABRIC_JOURNAL_MODE = "prepare_only";

  const result = await post();

  assert.equal(result.code, 202);
  assert.equal(result.body.status, "pending_evidence");
  assert.equal(registry().status, "pending_ledger");
  assert.equal(objects.size, 1);
  assert.equal(ledgerRecords.size, 0);
});

test("M15 journal Phase 1: invalid mode fails before writes", async () => {
  process.env.NEXUSMED_FABRIC_JOURNAL_MODE = "unsafe_fallback";

  const result = await post();

  assert.equal(result.code, 503);
  assert.equal(registry(), undefined);
  assert.equal(objects.size, 0);
  assert.equal(ledgerRecords.size, 0);
  assert.equal(journalAdapterCalls, 0);
});

test("M15 journal Phase 1: empty mode fails before writes", async () => {
  process.env.NEXUSMED_FABRIC_JOURNAL_MODE = "";

  const result = await post();

  assert.equal(result.code, 503);
  assert.equal(registry(), undefined);
  assert.equal(objects.size, 0);
  assert.equal(ledgerRecords.size, 0);
  assert.equal(journalAdapterCalls, 0);
});



function assertLegacyCoordinatorClaim() {
  const claim = db.prepare(`
    SELECT owner, transaction_id, document_hash
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id = ?
  `).get("REF-POST-TEST");

  assert.ok(claim);
  assert.equal(claim.owner, "legacy");
  assert.equal(claim.document_hash, hash);

  const expectedTxId = createHash("sha256")
    .update("M15-P2:REF-POST-TEST")
    .digest("hex");

  assert.equal(claim.transaction_id, expectedTxId);
  assert.equal(registry().status, "pending_ledger");
  assert.equal(registry().fabric_transaction_id, null);
}

test("M17 HTTP coordinator bypasses old journal adapter", async () => {
  const { migrateFabricSubmissionJournalV3 } =
    await import(
      "../src/services/fabricSubmissionJournalMigrationV3.js"
    );

  migrateFabricSubmissionJournalV3(db);

  process.env.NEXUSMED_FABRIC_JOURNAL_MODE = "prepare_only";

  const result = await post();

  assert.equal(result.code, 202);
  assert.equal(result.body.status, "pending_evidence");
  assert.equal(journalAdapterCalls, 0);
  assert.equal(calls85A.submitted, 1);
  assertLegacyCoordinatorClaim();
  assert.equal(ledgerRecords.size, 0);
  assert.equal(registry().status, "pending_ledger");
});

test("M17 HTTP remains independent of old adapter fault", async () => {
  process.env.NEXUSMED_FABRIC_JOURNAL_MODE = "prepare_only";
  journalAdapterFault = true;

  const result = await post();

  assert.equal(result.code, 202);
  assert.equal(result.body.status, "pending_evidence");
  assert.equal(journalAdapterCalls, 0);
  assert.equal(calls85A.submitted, 1);
  assertLegacyCoordinatorClaim();
  assert.equal(ledgerRecords.size, 0);
  assert.equal(registry().status, "pending_ledger");

  assert.equal(
    JSON.stringify(result.body).includes(
      "SYNTHETIC_SECRET_PATIENT_055"
    ),
    false
  );
});


function cleanupJournal56B() {
  // Isolated test database only.
  // An immutable prepared journal must never be
  // deleted this way from a real environment.
  db.exec(`
    DROP TRIGGER IF EXISTS
      trg_fabric_journal_v3_no_update;

    DROP TRIGGER IF EXISTS
      trg_fabric_journal_v3_no_delete;

    DROP TABLE IF EXISTS
      fabric_submission_journal_v3;
  `);
}

test("M17 HTTP records legacy ownership without journal gateway", async () => {
  const { migrateFabricSubmissionJournalV3 } =
    await import(
      "../src/services/fabricSubmissionJournalMigrationV3.js"
    );

  migrateFabricSubmissionJournalV3(db);

  try {
    useRealJournalAdapter56B = true;
    process.env.NEXUSMED_FABRIC_JOURNAL_MODE =
      "prepare_only";

    const result = await post();

    assert.equal(result.code, 202);
    assert.equal(result.body.status, "pending_evidence");

    assert.equal(gatewayCalls56B.factory, 0);
    assert.equal(gatewayCalls56B.created, 0);
    assert.equal(gatewayCalls56B.submitted, 0);
    assert.equal(gatewayCalls56B.disconnected, 0);

    const saved = db.prepare(`
      SELECT transaction_id, status
      FROM fabric_submission_journal_v3
      WHERE referral_id = ?
    `).get("REF-POST-TEST");

    assert.equal(saved, undefined);
    assert.equal(journalAdapterCalls, 0);
    assert.equal(calls85A.submitted, 1);
    assertLegacyCoordinatorClaim();
    assert.equal(registry().status, "pending_ledger");

    // The M14 mock ledger is never called.
    assert.equal(ledgerRecords.size, 0);

    assert.equal(
      JSON.stringify(result.body).includes(TXID_56B),
      false
    );
  } finally {
    cleanupJournal56B();
  }
});

test("M17 HTTP ignores inactive journal submit fault", async () => {
  const { migrateFabricSubmissionJournalV3 } =
    await import(
      "../src/services/fabricSubmissionJournalMigrationV3.js"
    );

  migrateFabricSubmissionJournalV3(db);

  try {
    useRealJournalAdapter56B = true;
    fakeJournalSubmitFailure56B = true;

    process.env.NEXUSMED_FABRIC_JOURNAL_MODE =
      "prepare_only";

    const result = await post();

    assert.equal(result.code, 202);
    assert.equal(result.body.status, "pending_evidence");

    assert.equal(gatewayCalls56B.submitted, 0);
    assert.equal(gatewayCalls56B.disconnected, 0);

    const saved = db.prepare(`
      SELECT transaction_id, status
      FROM fabric_submission_journal_v3
      WHERE referral_id = ?
    `).get("REF-POST-TEST");

    assert.equal(saved, undefined);
    assert.equal(journalAdapterCalls, 0);
    assert.equal(calls85A.submitted, 1);
    assertLegacyCoordinatorClaim();
    assert.equal(registry().status, "pending_ledger");

    assert.equal(
      JSON.stringify(result.body).includes(
        "SYNTHETIC_PRIVATE_PATIENT_056B"
      ),
      false
    );

    assert.equal(ledgerRecords.size, 0);
  } finally {
    cleanupJournal56B();
  }
});


test(
  "85A-P2: isolated POST enforces durable M15 boundaries",
  async () => {
    const statusFor = id => db.prepare(`
      SELECT status
      FROM referral_registry
      WHERE referral_id = ?
    `).get(id)?.status;

    const admissionFor = id => db.prepare(`
      SELECT document_hash
      FROM fabric_submission_admission_candidate_v3
      WHERE referral_id = ?
    `).get(id);

    const claimFor = id => db.prepare(`
      SELECT transaction_id
      FROM fabric_submission_ownership_txid_candidate_v3
      WHERE referral_id = ?
    `).get(id);

    // A. Successful mock submit MUST NOT commit.
    const successId = "REF-M15-SUCCESS-P2";

    const success = await post(
      requestBody({ referralId: successId })
    );

    assert.equal(success.code, 202);
    assert.equal(
      success.body.status,
      "pending_evidence"
    );
    assert.equal(
      statusFor(successId),
      "pending_ledger"
    );
    assert.equal(
      admissionFor(successId)?.document_hash,
      hash
    );
    assert.ok(claimFor(successId));
    assert.equal(calls85A.submitted, 1);
    assert.equal(ledgerRecords.size, 0);

    // B. Same request must not submit again.
    // Current HTTP route blocks duplicate object IDs.
    const replay = await post(
      requestBody({ referralId: successId })
    );

    assert.equal(replay.code, 409);
    assert.equal(calls85A.submitted, 1);
    assert.equal(
      statusFor(successId),
      "pending_ledger"
    );

    // C. Unknown outcome keeps durable claim.
    unknownOutcome85A = true;

    const unknownId = "REF-M15-UNKNOWN-P2";
    const unknown = await post(
      requestBody({ referralId: unknownId })
    );

    assert.equal(unknown.code, 202);
    assert.equal(
      unknown.body.status,
      "pending_review"
    );
    assert.ok(claimFor(unknownId));
    assert.equal(
      statusFor(unknownId),
      "pending_ledger"
    );
    assert.equal(calls85A.submitted, 2);

    unknownOutcome85A = false;

    // D. Server-side storage failure blocks Fabric.
    storageFault = "before_write";

    const storageId = "REF-M15-STORAGE-P2";
    const storage = await post(
      requestBody({ referralId: storageId })
    );

    assert.equal(storage.code, 202);
    assert.equal(
      storage.body.status,
      "pending_storage"
    );
    assert.equal(
      statusFor(storageId),
      "pending_storage"
    );
    assert.equal(claimFor(storageId), undefined);
    assert.equal(calls85A.submitted, 2);

    storageFault = null;

    // E. Simulated legacy writer has no admission.
    // Coordinator MUST block submission.
    skipAdmission85A = true;

    const legacyId = "REF-M15-LEGACY-P2";
    const legacy = await post(
      requestBody({ referralId: legacyId })
    );

    assert.equal(legacy.code, 202);
    assert.equal(
      legacy.body.status,
      "pending_review"
    );
    assert.equal(
      admissionFor(legacyId),
      undefined
    );
    assert.equal(
      claimFor(legacyId),
      undefined
    );
    assert.equal(
      statusFor(legacyId),
      "pending_ledger"
    );
    assert.equal(calls85A.submitted, 2);
    assert.equal(ledgerRecords.size, 0);
  }
);
