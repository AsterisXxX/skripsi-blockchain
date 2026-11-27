import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  reconcileAndCommitLiveM17,
} from "../src/services/fabricLiveRegistryCommitM17.js";

test("C8.3 rejects missing database", async () => {
  const result = await reconcileAndCommitLiveM17({
    referralId: "M17TEST001",
    objectKey: "unused",
  });

  assert.equal(result.status, "pending_evidence");
  assert.equal(result.allowFabricRetry, false);
  assert.equal(result.allowRegistryCommit, false);
});

test("C8.3 rejects non-staging database", async () => {
  const db = new Database(":memory:");

  try {
    const result = await reconcileAndCommitLiveM17({
      db,
      referralId: "M17TEST001",
      objectKey: "unused",
    });

    assert.equal(result.status, "pending_evidence");
    assert.equal(
      result.reason,
      "M17_COMMIT_RUNTIME_REJECTED"
    );
  } finally {
    db.close();
  }
});

test("C8.3 cannot commit using fake evidence callback", async () => {
  const result = await reconcileAndCommitLiveM17({
    referralId: "M17TEST001",
    objectKey: "unused",
    replayFinality: async () => ({
      status: "verified",
    }),
    readLedger: async () => ({
      status: "Aktif",
    }),
  });

  assert.equal(result.status, "pending_evidence");
});

test("C8.3 rejects invalid referral ID", async () => {
  const db = new Database(":memory:");

  try {
    const result = await reconcileAndCommitLiveM17({
      db,
      referralId: "../INVALID",
      objectKey: "unused",
    });

    assert.equal(result.status, "pending_evidence");
  } finally {
    db.close();
  }
});
