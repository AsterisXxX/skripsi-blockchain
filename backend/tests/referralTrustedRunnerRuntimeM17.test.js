import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import {
  runTrustedReconciliationM17,
} from "../src/services/referralTrustedReconciliationRunnerM17.js";

test("B03-B rejects an in-memory database", async () => {
  const db = new Database(":memory:");

  try {
    const before = db.serialize();

    const result = await runTrustedReconciliationM17({
      db,
      referralId: "B03_TEST_001",
    });

    assert.equal(result.status, "pending_evidence");
    assert.equal(result.reason, "B03_RUNTIME_REJECTED");
    assert.equal(result.allowFabricRetry, false);
    assert.equal(result.allowRegistryCommit, false);
    assert.deepEqual(db.serialize(), before);
  } finally {
    db.close();
  }
});

test("B03-B rejects missing database", async () => {
  const result = await runTrustedReconciliationM17({
    referralId: "B03_TEST_001",
  });

  assert.equal(result.status, "pending_evidence");
  assert.equal(result.reason, "B03_RUNTIME_REJECTED");
});
