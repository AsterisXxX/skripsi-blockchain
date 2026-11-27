import test from "node:test";
import assert from "node:assert/strict";

import {
  planReferralRecoveryV3,
} from "../src/services/referralRecoveryDecisionV3.js";

const base = Object.freeze({
  registryStatus: "pending_ledger",
  storageStatus: "verified",
  ledgerStatus: "missing",
  contextVerified: false,
  commitEvidenceVerified: false,
  recoveryMetadataAvailable: false,
});

function plan(overrides = {}) {
  return planReferralRecoveryV3({
    ...base,
    ...overrides,
  });
}

function expectAction(overrides, action, reason) {
  const result = plan(overrides);

  assert.equal(result.action, action);
  assert.equal(result.reason, reason);

  // This candidate never performs writes or grants
  // permission for Fabric/SQLite mutations.
  assert.equal(result.allowFabricSubmit, false);
  assert.equal(result.allowRegistryCommit, false);
}

test("missing durable context requires manual review", () => {
  expectAction(
    {},
    "manual_review",
    "DURABLE_RECOVERY_CONTEXT_UNAVAILABLE"
  );
});

test("available metadata still cannot trigger retry", () => {
  expectAction(
    { recoveryMetadataAvailable: true },
    "manual_review",
    "FABRIC_RESUBMISSION_REQUIRES_SEPARATE_AUTHORIZATION"
  );
});

test("unavailable Fabric evidence blocks recovery", () => {
  expectAction(
    { ledgerStatus: "unavailable" },
    "wait_for_evidence",
    "EVIDENCE_UNAVAILABLE"
  );
});

test("unavailable storage evidence blocks recovery", () => {
  expectAction(
    { storageStatus: "unavailable" },
    "wait_for_evidence",
    "EVIDENCE_UNAVAILABLE"
  );
});

test("missing MinIO object requires manual review", () => {
  expectAction(
    { storageStatus: "missing" },
    "manual_review",
    "STORAGE_MISSING"
  );
});

test("storage mismatch requires investigation", () => {
  expectAction(
    { storageStatus: "mismatch" },
    "investigate",
    "INTEGRITY_OR_IDENTITY_MISMATCH"
  );
});

test("ledger mismatch requires investigation", () => {
  expectAction(
    { ledgerStatus: "mismatch" },
    "investigate",
    "INTEGRITY_OR_IDENTITY_MISMATCH"
  );
});

test("verified hash without context is insufficient", () => {
  expectAction(
    { ledgerStatus: "verified" },
    "investigate",
    "REFERRAL_CONTEXT_NOT_VERIFIED"
  );
});

test("verified context still needs commit evidence", () => {
  expectAction(
    {
      ledgerStatus: "verified",
      contextVerified: true,
    },
    "verify_commit_evidence",
    "FABRIC_COMMIT_EVIDENCE_REQUIRED"
  );
});

test("verified ledger can be considered for review", () => {
  expectAction(
    {
      ledgerStatus: "verified",
      contextVerified: true,
      commitEvidenceVerified: true,
    },
    "review_registry_transition",
    "VERIFIED_LEDGER_AWAITING_REGISTRY_REVIEW"
  );
});

test("fully consistent committed referral needs no action", () => {
  expectAction(
    {
      registryStatus: "committed",
      ledgerStatus: "verified",
      contextVerified: true,
      commitEvidenceVerified: true,
    },
    "no_action",
    "CONSISTENT_COMMITTED_RECORD"
  );
});

test("committed registry without ledger is suspicious", () => {
  expectAction(
    { registryStatus: "committed" },
    "investigate",
    "COMMITTED_REGISTRY_WITH_MISSING_LEDGER"
  );
});

test("pending storage does not bypass commit checks", () => {
  expectAction(
    {
      registryStatus: "pending_storage",
      ledgerStatus: "verified",
      contextVerified: true,
      commitEvidenceVerified: true,
    },
    "review_registry_transition",
    "VERIFIED_LEDGER_AWAITING_REGISTRY_REVIEW"
  );
});

test("invalid evidence fails closed", () => {
  assert.throws(
    () => plan({ ledgerStatus: "unknown" }),
    /INVALID_RECOVERY_EVIDENCE/
  );

  assert.throws(
    () => plan({ contextVerified: "true" }),
    /INVALID_RECOVERY_EVIDENCE/
  );

  assert.throws(
    () => planReferralRecoveryV3(null),
    /INVALID_RECOVERY_EVIDENCE/
  );
});

test("no patient identifier or secret is returned", () => {
  const result = plan({
    recoveryMetadataAvailable: true,
  });

  assert.deepEqual(Object.keys(result).sort(), [
    "action",
    "allowFabricSubmit",
    "allowRegistryCommit",
    "reason",
  ].sort());

  assert.equal(
    JSON.stringify(result).includes("patientId"),
    false
  );
});

test("input is not mutated", () => {
  const input = {
    ...base,
    ledgerStatus: "verified",
  };

  const before = structuredClone(input);

  planReferralRecoveryV3(input);

  assert.deepEqual(input, before);
});
