import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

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
  migrateSubmissionContextM17,
  persistSubmissionContextM17,
} from "../src/services/fabricSubmissionContextM17.js";
import {
  coordinateFabricSubmissionCandidateV3,
} from "../src/services/fabricSubmissionCoordinatorCandidateV3.js";

const REF = "M17STRICTCOORD001";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-12-01T12:00:00.000Z";
const PATIENT = "SYNTHETIC001";

function fixture(t, withContext = true) {
  const db = new Database(":memory:");
  t.after(() => db.close());

  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      fabric_transaction_id TEXT
    );
  `);

  migrateFabricSubmissionJournalV3(db);
  migrateTxIdOwnershipCandidateV3(db);
  migrateAdmissionCandidateV3(db);
  migrateSubmissionContextM17(db);

  db.prepare(`
    INSERT INTO referral_registry
      (referral_id, document_hash, status)
    VALUES (?, ?, 'pending_ledger')
  `).run(REF, HASH);

  db.prepare(`
    INSERT INTO fabric_submission_admission_candidate_v3
      (referral_id, document_hash)
    VALUES (?, ?)
  `).run(REF, HASH);

  if (withContext) {
    persistSubmissionContextM17(db, {
      referralId: REF,
      documentHash: HASH,
      patientId: PATIENT,
      timestamp: TIME,
    });
  }

  return db;
}

function ownership(db) {
  return db.prepare(`
    SELECT owner, transaction_id
    FROM fabric_submission_ownership_txid_candidate_v3
    WHERE referral_id = ?
  `).get(REF);
}

function mockContract(db, { failSubmit = false } = {}) {
  const state = {
    created: 0,
    submitted: 0,
  };

  const contract = {
    createTransaction(name) {
      assert.equal(name, "CreateReferral");
      state.created++;

      return {
        setEndorsingOrganizations(...orgs) {
          assert.deepEqual(orgs, ["Org1MSP", "Org2MSP"]);
        },
        getTransactionId() {
          return TX;
        },
        async submit(...args) {
          assert.deepEqual(args, [
            REF, PATIENT, "Org2MSP", HASH, TIME,
          ]);

          // Must be durable before the external operation.
          assert.deepEqual(ownership(db), {
            owner: "legacy",
            transaction_id: TX,
          });

          state.submitted++;

          if (failSubmit) {
            throw new Error("SYNTHETIC_UNKNOWN_OUTCOME");
          }

          return Buffer.from("synthetic");
        },
      };
    },
  };

  return { contract, state };
}

function input(db, contract, overrides = {}) {
  return {
    db,
    contract,
    owner: "legacy",
    claimPolicy: "ubuntu_strict",
    referralId: REF,
    patientId: PATIENT,
    receiverId: "Org2MSP",
    documentHash: HASH,
    timestamp: TIME,
    storageConfirmed: true,
    ...overrides,
  };
}

async function withDisabledWriteFlags(fn) {
  const keys = [
    "NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED",
    "NEXUSMED_M17_STAGING_GATEWAY_ENABLED",
  ];

  const old = Object.fromEntries(
    keys.map(key => [key, process.env[key]]),
  );

  for (const key of keys) process.env[key] = "false";

  try {
    return await fn();
  } finally {
    for (const key of keys) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  }
}

test("strict mode requires context with write flags disabled", async t => {
  await withDisabledWriteFlags(async () => {
    const db = fixture(t, false);
    const { contract, state } = mockContract(db);

    await assert.rejects(
      coordinateFabricSubmissionCandidateV3(
        input(db, contract),
      ),
      /M17_CONTEXT_MISMATCH/,
    );

    assert.equal(state.created, 0);
    assert.equal(state.submitted, 0);
    assert.equal(ownership(db), undefined);
  });
});

test("strict mode rejects mismatched patient before TxID", async t => {
  await withDisabledWriteFlags(async () => {
    const db = fixture(t);
    const { contract, state } = mockContract(db);

    await assert.rejects(
      coordinateFabricSubmissionCandidateV3(
        input(db, contract, { patientId: "OTHER" }),
      ),
      /M17_CONTEXT_MISMATCH/,
    );

    assert.equal(state.created, 0);
    assert.equal(state.submitted, 0);
    assert.equal(ownership(db), undefined);
  });
});

test("strict mode persists ownership before mock submit", async t => {
  await withDisabledWriteFlags(async () => {
    const db = fixture(t);
    const { contract, state } = mockContract(db);

    const result = await coordinateFabricSubmissionCandidateV3(
      input(db, contract),
    );

    assert.equal(result.status, "pending_evidence");
    assert.equal(result.allowFabricRetry, false);
    assert.equal(result.allowRegistryCommit, false);
    assert.equal(state.created, 1);
    assert.equal(state.submitted, 1);

    assert.deepEqual(ownership(db), {
      owner: "legacy",
      transaction_id: TX,
    });
  });
});

test("unknown outcome retains claim and blocks retry", async t => {
  await withDisabledWriteFlags(async () => {
    const db = fixture(t);
    const { contract, state } = mockContract(db, {
      failSubmit: true,
    });

    await assert.rejects(
      coordinateFabricSubmissionCandidateV3(
        input(db, contract),
      ),
      /COORDINATOR_SUBMISSION_UNCONFIRMED/,
    );

    assert.equal(state.submitted, 1);
    assert.equal(ownership(db)?.transaction_id, TX);

    const second = mockContract(db);

    await assert.rejects(
      coordinateFabricSubmissionCandidateV3(
        input(db, second.contract),
      ),
    );

    assert.equal(second.state.submitted, 0);
    assert.equal(ownership(db)?.transaction_id, TX);
  });
});

test("invalid claim policy fails before creating transaction", async t => {
  const db = fixture(t);
  const { contract, state } = mockContract(db);

  await assert.rejects(
    coordinateFabricSubmissionCandidateV3(
      input(db, contract, { claimPolicy: "unknown" }),
    ),
    /COORDINATOR_PRECONDITION_FAILED/,
  );

  assert.equal(state.created, 0);
  assert.equal(state.submitted, 0);
});

test("strict coordinator rejects wrong timestamp before TxID", async t => {
  await withDisabledWriteFlags(async () => {
    const db = fixture(t);
    const { contract, state } = mockContract(db);

    await assert.rejects(
      coordinateFabricSubmissionCandidateV3(
        input(db, contract, {
          timestamp: "2026-12-01T13:00:00.000Z",
        }),
      ),
      /M17_CONTEXT_MISMATCH/,
    );

    assert.equal(state.created, 0);
    assert.equal(state.submitted, 0);
    assert.equal(ownership(db), undefined);
  });
});

test("strict coordinator rejects wrong hash before TxID", async t => {
  await withDisabledWriteFlags(async () => {
    const db = fixture(t);
    const { contract, state } = mockContract(db);

    await assert.rejects(
      coordinateFabricSubmissionCandidateV3(
        input(db, contract, {
          documentHash: "c".repeat(64),
        }),
      ),
      /M17_CONTEXT_MISMATCH/,
    );

    assert.equal(state.created, 0);
    assert.equal(state.submitted, 0);
    assert.equal(ownership(db), undefined);
  });
});

test("strict coordinator claim insertion failure blocks submit", async t => {
  await withDisabledWriteFlags(async () => {
    const db = fixture(t);
    const { contract, state } = mockContract(db);

    db.exec(`
      CREATE TRIGGER strict_coordinator_reject_insert
      BEFORE INSERT
      ON fabric_submission_ownership_txid_candidate_v3
      BEGIN
        SELECT RAISE(
          ABORT,
          'SYNTHETIC_OWNERSHIP_FAILURE'
        );
      END;
    `);

    await assert.rejects(
      coordinateFabricSubmissionCandidateV3(
        input(db, contract),
      ),
      /SYNTHETIC_OWNERSHIP_FAILURE/,
    );

    assert.equal(state.created, 1);
    assert.equal(state.submitted, 0);
    assert.equal(ownership(db), undefined);

    db.exec("DROP TRIGGER strict_coordinator_reject_insert");

    const second = mockContract(db);

    const result = await coordinateFabricSubmissionCandidateV3(
      input(db, second.contract),
    );

    assert.equal(result.status, "pending_evidence");
    assert.equal(second.state.submitted, 1);
    assert.equal(ownership(db)?.transaction_id, TX);
  });
});
