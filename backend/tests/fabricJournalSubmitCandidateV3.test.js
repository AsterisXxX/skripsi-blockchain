import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  submitPreparedReferralCandidateV3 as run,
} from "../src/services/fabricJournalSubmitCandidateV3.js";

import {
  migrateFabricSubmissionJournalV3,
} from "../src/services/fabricSubmissionJournalMigrationV3.js";

import {
  findFabricSubmissionV3,
} from "../src/services/fabricSubmissionJournalV3.js";

const REF = "REF-SYNTH-040";
const PAT = "PAT-SYNTH-040";
const HASH = "a".repeat(64);
const TXID = "b".repeat(64);
const TIME = "2026-11-18T16:50:00.000Z";

function fixture() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      fabric_transaction_id TEXT
    );
  `);

  db.prepare(`
    INSERT INTO referral_registry (
      referral_id, document_hash, status
    ) VALUES (?, ?, 'pending_ledger')
  `).run(REF, HASH);

  migrateFabricSubmissionJournalV3(db);

  return db;
}

function setup(db, overrides = {}) {
  const calls = [];

  const transaction = {
    getTransactionId() {
      calls.push("getTxId");
      return overrides.transactionId ?? TXID;
    },

    setEndorsingOrganizations(...orgs) {
      calls.push("endorsers");
      assert.deepEqual(orgs, [
        "Org1MSP",
        "Org2MSP"
      ]);

      if (overrides.endorserFailure) {
        throw new Error("SYNTHETIC_ENDORSER_FAILURE");
      }
    },

    async submit(...args) {
      calls.push("submit");

      // Durable journal must already exist.
      const saved = findFabricSubmissionV3(db, REF);

      assert.equal(saved.status, "prepared");
      assert.equal(
        saved.transaction_id,
        overrides.transactionId ?? TXID
      );

      assert.deepEqual(args, [
        REF, PAT, "Org2MSP", HASH, TIME
      ]);

      if (overrides.submitFailure) {
        throw new Error(
          "SYNTHETIC_SDK_ERROR_" + PAT
        );
      }

      return Buffer.from("synthetic-response");
    }
  };

  const contract = {
    createTransaction(name) {
      calls.push("createTransaction");
      assert.equal(name, "CreateReferral");
      return transaction;
    }
  };

  return { contract, calls };
}

function input(db, contract, overrides = {}) {
  return {
    db,
    contract,
    mode: "prepare_only",
    storageConfirmed: true,
    referralId: REF,
    patientId: PAT,
    receiverId: "Org2MSP",
    documentHash: HASH,
    timestamp: TIME,
    ...overrides,
  };
}

test("journal exists before same transaction submits", async () => {
  const db = fixture();

  try {
    const { contract, calls } = setup(db);

    const result = await run(input(db, contract));

    assert.deepEqual(calls, [
      "createTransaction",
      "endorsers",
      "getTxId",
      "submit"
    ]);

    assert.equal(result.status, "pending_evidence");
    assert.equal(result.transactionId, TXID);
    assert.equal(result.allowRegistryCommit, false);
    assert.equal(result.allowFabricRetry, false);
  } finally {
    db.close();
  }
});

test("disabled candidate never creates a transaction", async () => {
  const db = fixture();

  try {
    const { contract, calls } = setup(db);

    await assert.rejects(
      run(input(db, contract, { mode: "disabled" })),
      /JOURNAL_CANDIDATE_NOT_ENABLED/
    );

    assert.deepEqual(calls, []);
  } finally {
    db.close();
  }
});

test("unconfirmed storage prevents transaction creation", async () => {
  const db = fixture();

  try {
    const { contract, calls } = setup(db);

    await assert.rejects(
      run(input(db, contract, {
        storageConfirmed: false
      })),
      /JOURNAL_CANDIDATE_STORAGE_UNCONFIRMED/
    );

    assert.deepEqual(calls, []);
  } finally {
    db.close();
  }
});

test("pending_storage prevents transaction creation", async () => {
  const db = fixture();

  try {
    db.prepare(`
      UPDATE referral_registry
      SET status = 'pending_storage'
    `).run();

    const { contract, calls } = setup(db);

    await assert.rejects(
      run(input(db, contract)),
      /JOURNAL_CANDIDATE_REGISTRY_NOT_READY/
    );

    assert.deepEqual(calls, []);
  } finally {
    db.close();
  }
});

test("existing journal prevents second transaction", async () => {
  const db = fixture();

  try {
    const first = setup(db);

    await run(input(db, first.contract));

    const second = setup(db);

    await assert.rejects(
      run(input(db, second.contract)),
      /JOURNAL_CANDIDATE_EXISTING_ATTEMPT/
    );

    assert.deepEqual(second.calls, []);
  } finally {
    db.close();
  }
});

test("invalid TxID prevents submission", async () => {
  const db = fixture();

  try {
    const { contract, calls } = setup(db, {
      transactionId: "INVALID"
    });

    await assert.rejects(
      run(input(db, contract)),
      /FABRIC_JOURNAL_POLICY_INVALID_METADATA/
    );

    assert.equal(calls.includes("submit"), false);
    assert.equal(findFabricSubmissionV3(db, REF), null);
  } finally {
    db.close();
  }
});

test("missing journal schema prevents submission", async () => {
  const db = fixture();

  try {
    db.exec(`
      DROP TRIGGER trg_fabric_journal_v3_no_update;
      DROP TRIGGER trg_fabric_journal_v3_no_delete;
      DROP TABLE fabric_submission_journal_v3;
    `);

    const { contract, calls } = setup(db);

    await assert.rejects(
      run(input(db, contract))
    );

    assert.equal(calls.includes("submit"), false);
  } finally {
    db.close();
  }
});

test("endorser setup failure leaves no journal", async () => {
  const db = fixture();

  try {
    const { contract, calls } = setup(db, {
      endorserFailure: true
    });

    await assert.rejects(
      run(input(db, contract)),
      /SYNTHETIC_ENDORSER_FAILURE/
    );

    assert.equal(calls.includes("submit"), false);
    assert.equal(findFabricSubmissionV3(db, REF), null);
  } finally {
    db.close();
  }
});

test("SDK timeout keeps journal prepared", async () => {
  const db = fixture();

  try {
    const { contract } = setup(db, {
      submitFailure: true
    });

    await assert.rejects(
      run(input(db, contract)),
      error => {
        assert.equal(
          error.message,
          "FABRIC_SUBMISSION_UNCONFIRMED"
        );

        assert.equal(
          error.message.includes(PAT),
          false
        );

        return true;
      }
    );

    assert.equal(
      findFabricSubmissionV3(db, REF).status,
      "prepared"
    );
  } finally {
    db.close();
  }
});

test("candidate result excludes patient identifier", async () => {
  const db = fixture();

  try {
    const { contract } = setup(db);

    const result = await run(input(db, contract));

    assert.equal(
      JSON.stringify(result).includes(PAT),
      false
    );

    assert.equal(
      JSON.stringify(result).includes(HASH),
      false
    );
  } finally {
    db.close();
  }
});
