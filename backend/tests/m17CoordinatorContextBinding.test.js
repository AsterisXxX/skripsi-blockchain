import test from "node:test";
import assert from "node:assert/strict";

import {
  coordinateFabricSubmissionCandidateV3,
} from "../src/services/fabricSubmissionCoordinatorCandidateV3.js";

import {
  inspectLiveReconciliationM17,
} from "../src/services/fabricLiveReconciliationM17.js";

import {
  reconcileAndCommitLiveM17,
} from "../src/services/fabricLiveRegistryCommitM17.js";

const ID = "M17CTXTEST";
const HASH = "a".repeat(64);
const TIME = "2026-11-26T02:00:00.000Z";

async function withStagingEnv(fn) {
  const changes = {
    NODE_ENV: "staging",
    WSL_DISTRO_NAME: "NEXUSMED-M17",
    HOME: "/home/nexus/nexusmed-m17/data/backend-home",
    NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED: "true",
    NEXUSMED_M17_STAGING_GATEWAY_ENABLED: "true",
    NEXUSMED_M17_STAGING_DATABASE_ENABLED: "true",
    NEXUSMED_FABRIC_JOURNAL_MODE: "disabled",
  };

  const old = {};

  for (const [key, value] of Object.entries(changes)) {
    old[key] = process.env[key];
    process.env[key] = value;
  }

  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function coordinatorFixture(context) {
  let created = 0;

  return {
    db: {
      prepare() {
        return {
          get() {
            return context;
          },
        };
      },
    },
    contract: {
      createTransaction() {
        created++;
        throw new Error("MUST_NOT_CREATE_TX");
      },
    },
    get created() {
      return created;
    },
  };
}

function input(f) {
  return {
    db: f.db,
    contract: f.contract,
    owner: "legacy",
    referralId: ID,
    patientId: "SYNTHETIC001",
    receiverId: "Org2MSP",
    documentHash: HASH,
    timestamp: TIME,
    storageConfirmed: true,
  };
}

function context(overrides = {}) {
  return {
    status: "pending_ledger",
    document_hash: HASH,
    registry_hash: HASH,
    admission_hash: HASH,
    patient_id: "SYNTHETIC001",
    submitted_timestamp: TIME,
    ...overrides,
  };
}

test("C8.5 missing context blocks TxID", async () => {
  await withStagingEnv(async () => {
    const f = coordinatorFixture(undefined);

    await assert.rejects(
      coordinateFabricSubmissionCandidateV3(input(f)),
      /M17_CONTEXT_MISMATCH/
    );

    assert.equal(f.created, 0);
  });
});

test("C8.5 wrong patient blocks TxID", async () => {
  await withStagingEnv(async () => {
    const f = coordinatorFixture(
      context({ patient_id: "OTHER" })
    );

    await assert.rejects(
      coordinateFabricSubmissionCandidateV3(input(f)),
      /M17_CONTEXT_MISMATCH/
    );

    assert.equal(f.created, 0);
  });
});

test("C8.5 wrong timestamp blocks TxID", async () => {
  await withStagingEnv(async () => {
    const f = coordinatorFixture(
      context({
        submitted_timestamp: "2026-11-25T02:00:00.000Z",
      })
    );

    await assert.rejects(
      coordinateFabricSubmissionCandidateV3(input(f)),
      /M17_CONTEXT_MISMATCH/
    );

    assert.equal(f.created, 0);
  });
});

test("C8.5 noncanonical object key fails closed", async () => {
  await withStagingEnv(async () => {
    const db = {
      name:
        "/home/nexus/nexusmed-m17/data/backend-home/" +
        ".local/share/nexusmed/test/auth-test.db",
      prepare() {
        throw new Error("DB_SHOULD_NOT_BE_READ");
      },
      transaction() {
        throw new Error("DB_SHOULD_NOT_BE_WRITTEN");
      },
    };

    const objectKey = "referrals/OTHER.json";

    const inspection =
      await inspectLiveReconciliationM17({
        db,
        referralId: ID,
        objectKey,
      });

    assert.equal(
      inspection.reason,
      "M17_INVALID_STORAGE_REFERENCE"
    );

    const commit =
      await reconcileAndCommitLiveM17({
        db,
        referralId: ID,
        objectKey,
      });

    assert.equal(
      commit.reason,
      "M17_NONCANONICAL_STORAGE_KEY"
    );
    assert.equal(commit.allowRegistryCommit, false);
  });
});
