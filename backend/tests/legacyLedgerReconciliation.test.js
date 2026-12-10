import test from "node:test";
import assert from "node:assert/strict";

import {
  inspectPendingLedger,
} from "../src/services/legacyLedgerReconciliation.js";

const referralId = "SAFE_TEST_001";
const documentHash = "a".repeat(64);

const makeDb = (status = "pending_ledger") => ({
  prepare: () => ({
    get: () => ({
      referral_id: referralId,
      status,
      document_hash: documentHash,
      fabric_transaction_id: null,
    }),
  }),
});

test("matching ledger does not authorize commit or resubmit", async () => {
  const result = await inspectPendingLedger({
    db: makeDb(),
    referralId,
    readLedger: async () => ({
      referralId,
      recordHash: documentHash,
    }),
  });

  assert.equal(result.status, "ledger_record_verified");
  assert.equal(result.allowResubmit, false);
  assert.equal(result.allowRegistryCommit, false);
});

test("hash mismatch fails closed", async () => {
  const result = await inspectPendingLedger({
    db: makeDb(),
    referralId,
    readLedger: async () => ({
      referralId,
      recordHash: "b".repeat(64),
    }),
  });

  assert.equal(result.status, "integrity_mismatch");
  assert.equal(result.allowResubmit, false);
});

test("ledger timeout never authorizes retry", async () => {
  const result = await inspectPendingLedger({
    db: makeDb(),
    referralId,
    readLedger: async () => {
      throw new Error("TIMEOUT");
    },
  });

  assert.equal(result.status, "ledger_unconfirmed");
  assert.equal(result.allowResubmit, false);
});

test("committed registry is not reconciled again", async () => {
  const result = await inspectPendingLedger({
    db: makeDb("committed"),
    referralId,
    readLedger: async () => {
      throw new Error("MUST_NOT_BE_CALLED");
    },
  });

  assert.equal(result.status, "not_pending");
});
