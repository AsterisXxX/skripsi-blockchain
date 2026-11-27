import test from "node:test";
import assert from "node:assert/strict";

import {
  evaluateFabricJournalPolicyV3 as evaluate,
} from "../src/services/fabricJournalIntegrationPolicyV3.js";

const REF = "REF-SYNTH-038";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-11-18T16:30:00.000Z";

function fixture(changes = {}) {
  return {
    mode: "prepare_only",
    referralId: REF,
    transactionId: TX,
    documentHash: HASH,
    timestamp: TIME,
    storageConfirmed: true,
    registry: {
      referral_id: REF,
      document_hash: HASH,
      status: "pending_ledger",
    },
    ...changes,
  };
}

test("default mode is disabled", () => {
  const result = evaluate();

  assert.equal(result.mode, "disabled");
  assert.equal(result.journalRequired, false);
  assert.equal(result.allowFabricSubmit, false);
});

test("disabled mode does not require metadata", () => {
  const result = evaluate({
    mode: "disabled",
    storageConfirmed: false,
  });

  assert.equal(result.readyToPrepare, false);
  assert.equal(result.allowRegistryCommit, false);
});

test("unknown mode fails closed", () => {
  assert.throws(
    () => evaluate(fixture({ mode: "enabled" })),
    /FABRIC_JOURNAL_POLICY_INVALID_MODE/
  );
});

test("ready candidate requires journal preparation", () => {
  const result = evaluate(fixture());

  assert.equal(result.journalRequired, true);
  assert.equal(result.readyToPrepare, true);
  assert.equal(result.allowFabricSubmit, false);
  assert.equal(result.allowRegistryCommit, false);
  assert.equal(result.allowFabricRetry, false);
});

test("unconfirmed storage fails closed", () => {
  assert.throws(
    () => evaluate(fixture({
      storageConfirmed: false,
    })),
    /FABRIC_JOURNAL_POLICY_STORAGE_NOT_CONFIRMED/
  );
});

test("pending_storage is rejected", () => {
  const input = fixture();
  input.registry.status = "pending_storage";

  assert.throws(
    () => evaluate(input),
    /FABRIC_JOURNAL_POLICY_REGISTRY_NOT_READY/
  );
});

test("committed registry is rejected", () => {
  const input = fixture();
  input.registry.status = "committed";

  assert.throws(
    () => evaluate(input),
    /FABRIC_JOURNAL_POLICY_REGISTRY_NOT_READY/
  );
});

test("registry document hash mismatch rejected", () => {
  const input = fixture();
  input.registry.document_hash = "c".repeat(64);

  assert.throws(
    () => evaluate(input),
    /FABRIC_JOURNAL_POLICY_REGISTRY_NOT_READY/
  );
});

test("registry referral mismatch rejected", () => {
  const input = fixture();
  input.registry.referral_id = "REF-OTHER";

  assert.throws(
    () => evaluate(input),
    /FABRIC_JOURNAL_POLICY_REGISTRY_NOT_READY/
  );
});

test("invalid SDK transaction ID rejected", () => {
  assert.throws(
    () => evaluate(fixture({
      transactionId: "not-a-txid",
    })),
    /FABRIC_JOURNAL_POLICY_INVALID_METADATA/
  );
});

test("missing timestamp rejected", () => {
  assert.throws(
    () => evaluate(fixture({
      timestamp: null,
    })),
    /FABRIC_JOURNAL_POLICY_INVALID_METADATA/
  );
});

test("policy never grants submit or retry", () => {
  for (const input of [
    {},
    { mode: "disabled" },
    fixture(),
  ]) {
    const result = evaluate(input);

    assert.equal(result.allowFabricSubmit, false);
    assert.equal(result.allowFabricRetry, false);
    assert.equal(result.allowRegistryCommit, false);
  }
});

test("policy does not expose patient information", () => {
  const result = evaluate(fixture());

  assert.equal(
    JSON.stringify(result).includes("PAT-SYNTH"),
    false
  );

  assert.equal(
    JSON.stringify(result).includes(HASH),
    false
  );
});

test("input is not mutated", () => {
  const input = fixture();
  const before = JSON.stringify(input);

  evaluate(input);

  assert.equal(JSON.stringify(input), before);
});
