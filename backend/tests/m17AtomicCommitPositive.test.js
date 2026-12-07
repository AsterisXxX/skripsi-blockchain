import test, { mock } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

const STAGING_DB =
  "/home/nexus/nexusmed-m17/data/backend-home/" +
  ".local/share/nexusmed/test/auth-test.db";

const ID = "M17C9SYNTHETIC";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-11-26T02:00:00.000Z";

let activeEvidence;
let beforeEvidenceReturn = () => {};

const liveUrl = new URL(
  "../src/services/fabricLiveReconciliationM17.js",
  import.meta.url
);

// Test-only module replacement. The real production
// commit function is exercised, but remote evidence
// is mocked exclusively inside this test process.
mock.module(liveUrl, {
  namedExports: {
    inspectLiveReconciliationM17: async () => {
      beforeEvidenceReturn();
      return activeEvidence;
    },
  },
});

const { reconcileAndCommitLiveM17 } = await import(
  "../src/services/fabricLiveRegistryCommitM17.js"
);

function setEnvironment() {
  const entries = {
    NODE_ENV: "staging",
    WSL_DISTRO_NAME: "NEXUSMED-M17",
    HOME: "/home/nexus/nexusmed-m17/data/backend-home",
    NEXUSMED_M17_STAGING_GATEWAY_ENABLED: "true",
    NEXUSMED_M17_STAGING_DATABASE_ENABLED: "true",
    NEXUSMED_FABRIC_JOURNAL_MODE: "disabled",
  };

  const previous = {};

  for (const [key, value] of Object.entries(entries)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }

  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function fixture() {
  const sqlite = new Database(":memory:");

  sqlite.pragma("foreign_keys = ON");

  sqlite.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      fabric_transaction_id TEXT
    );

    CREATE TABLE fabric_submission_admission_candidate_v3 (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL
    );

    CREATE TABLE fabric_submission_ownership_txid_candidate_v3 (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      transaction_id TEXT NOT NULL,
      owner TEXT NOT NULL
    );

    CREATE TABLE fabric_submission_context_m17 (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      patient_id TEXT NOT NULL,
      submitted_timestamp TEXT NOT NULL
    );
  `);

  sqlite.prepare(`
    INSERT INTO referral_registry
    VALUES (?, ?, 'pending_ledger', NULL)
  `).run(ID, HASH);

  sqlite.prepare(`
    INSERT INTO fabric_submission_admission_candidate_v3
    VALUES (?, ?)
  `).run(ID, HASH);

  sqlite.prepare(`
    INSERT INTO fabric_submission_ownership_txid_candidate_v3
    VALUES (?, ?, ?, 'legacy')
  `).run(ID, HASH, TX);

  sqlite.prepare(`
    INSERT INTO fabric_submission_context_m17
    VALUES (?, ?, ?, ?)
  `).run(ID, HASH, "SYNTHETIC001", TIME);

  // Test-only facade supplies the expected staging
  // pathname while all SQL runs on isolated memory DB.
  const db = new Proxy(sqlite, {
    get(target, property) {
      if (property === "name") return STAGING_DB;
      const value = Reflect.get(target, property, target);
      return typeof value === "function"
        ? value.bind(target)
        : value;
    },
  });

  activeEvidence = {
    status: "evidence_verified",
    referralId: ID,
    documentHash: HASH,
    transactionId: TX,
    owner: "legacy",
  };

  beforeEvidenceReturn = () => {};

  return {
    sqlite,
    db,
    row() {
      return sqlite.prepare(`
        SELECT status, fabric_transaction_id
        FROM referral_registry
        WHERE referral_id = ?
      `).get(ID);
    },
    close() {
      sqlite.close();
    },
  };
}

async function commit(db) {
  return reconcileAndCommitLiveM17({
    db,
    referralId: ID,
  });
}

const restoreEnvironment = setEnvironment();

try {
  test("PR01 direct commit rejects active journal", async () => {
  const f = fixture();
  const previous = process.env.NEXUSMED_FABRIC_JOURNAL_MODE;

  try {
    process.env.NEXUSMED_FABRIC_JOURNAL_MODE = "prepare_only";

    const result = await commit(f.db);

    assert.equal(result.status, "pending_evidence");
    assert.equal(result.reason, "M17_COMMIT_RUNTIME_REJECTED");
    assert.equal(result.allowFabricRetry, false);
    assert.equal(result.allowRegistryCommit, false);

    assert.deepEqual(f.row(), {
      status: "pending_ledger",
      fabric_transaction_id: null,
    });
  } finally {
    if (previous === undefined) {
      delete process.env.NEXUSMED_FABRIC_JOURNAL_MODE;
    } else {
      process.env.NEXUSMED_FABRIC_JOURNAL_MODE = previous;
    }

    f.close();
  }
});
  test("C9 valid evidence commits registry atomically", async () => {
    const f = fixture();

    try {
      const result = await commit(f.db);

      assert.equal(result.status, "committed");
      assert.equal(result.transactionId, TX);
      assert.equal(result.allowFabricRetry, false);
      assert.equal(result.allowRegistryCommit, false);

      assert.deepEqual(f.row(), {
        status: "committed",
        fabric_transaction_id: TX,
      });
    } finally {
      f.close();
    }
  });

  test("C9 duplicate commit cannot commit twice", async () => {
    const f = fixture();

    try {
      const first = await commit(f.db);
      const second = await commit(f.db);

      assert.equal(first.status, "committed");
      assert.equal(second.status, "pending_evidence");
      assert.equal(second.allowFabricRetry, false);
      assert.equal(f.row().fabric_transaction_id, TX);
    } finally {
      f.close();
    }
  });

  test("C9 changed ownership blocks commit", async () => {
    const f = fixture();

    try {
      beforeEvidenceReturn = () => {
        f.sqlite.prepare(`
          UPDATE fabric_submission_ownership_txid_candidate_v3
          SET transaction_id = ?
          WHERE referral_id = ?
        `).run("c".repeat(64), ID);
      };

      const result = await commit(f.db);

      assert.equal(result.status, "pending_evidence");
      assert.deepEqual(f.row(), {
        status: "pending_ledger",
        fabric_transaction_id: null,
      });
    } finally {
      f.close();
    }
  });

  test("C9 missing admission blocks commit", async () => {
    const f = fixture();

    try {
      f.sqlite.prepare(`
        DELETE FROM fabric_submission_admission_candidate_v3
        WHERE referral_id = ?
      `).run(ID);

      const result = await commit(f.db);

      assert.equal(result.status, "pending_evidence");
      assert.equal(f.row().status, "pending_ledger");
    } finally {
      f.close();
    }
  });

  test("C9 missing context blocks commit", async () => {
    const f = fixture();

    try {
      f.sqlite.prepare(`
        DELETE FROM fabric_submission_context_m17
        WHERE referral_id = ?
      `).run(ID);

      const result = await commit(f.db);

      assert.equal(result.status, "pending_evidence");
      assert.equal(f.row().status, "pending_ledger");
      assert.equal(f.row().fabric_transaction_id, null);
    } finally {
      f.close();
    }
  });
} finally {
  // Environment restoration occurs after registration
  // of tests, so keep staging variables active until
  // the test process exits.
  process.once("beforeExit", restoreEnvironment);
}
