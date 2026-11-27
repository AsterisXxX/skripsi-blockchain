import test from "node:test";
import assert from "node:assert/strict";

import {
  validateTrustedReferralContextV3,
} from "../src/services/trustedReferralContextV3.js";

const HASH = "a".repeat(64);

const context = {
  referralId: "REF-M15-CONTEXT-001",
  patientId: "PAT-SYNTH-001",
  senderInstitutionId: "org1",
  receiverInstitutionId: "org2",
  targetDepartmentId: "poli_umum_org2",
};

const registry = {
  referral_id: context.referralId,
  sender_institution_id: "org1",
  receiver_institution_id: "org2",
  target_department_id: "poli_umum_org2",
  document_hash: HASH,
  status: "committed",
};

const ledger = {
  referralId: context.referralId,
  patientId: context.patientId,
  senderHospitalId: "Org1MSP",
  receiverHospitalId: "Org2MSP",
  recordHash: HASH,
};

function validate(changes = {}) {
  return validateTrustedReferralContextV3({
    context,
    registry,
    ledger,
    expectedHash: HASH,
    ...changes,
  });
}

function reject(changes, pattern) {
  assert.throws(() => validate(changes), pattern);
}

test("matching SQLite and Fabric context accepted", () => {
  const result = validate();

  assert.deepEqual(result.context, context);
  assert.equal(result.documentHash, HASH);
  assert.match(
    result.canonical,
    /^NexusMed-ReferralContext-v3\n/
  );
});

test("cross-referral substitution rejected by SQLite", () => {
  reject({
    registry: {
      ...registry,
      referral_id: "REF-OTHER",
    },
  }, /REFERRAL_SQLITE_CONTEXT_MISMATCH/);
});

test("cross-referral substitution rejected by Fabric", () => {
  reject({
    ledger: {
      ...ledger,
      referralId: "REF-OTHER",
    },
  }, /REFERRAL_FABRIC_CONTEXT_MISMATCH/);
});

test("wrong patient ID rejected", () => {
  reject({
    ledger: {
      ...ledger,
      patientId: "PAT-SYNTH-OTHER",
    },
  }, /REFERRAL_FABRIC_CONTEXT_MISMATCH/);
});

test("wrong department rejected", () => {
  reject({
    registry: {
      ...registry,
      target_department_id: "poli_lain_org2",
    },
  }, /REFERRAL_SQLITE_CONTEXT_MISMATCH/);
});

test("wrong sender institution rejected", () => {
  reject({
    registry: {
      ...registry,
      sender_institution_id: "unknown",
    },
  }, /REFERRAL_SQLITE_CONTEXT_MISMATCH/);
});

test("wrong receiver institution rejected", () => {
  reject({
    registry: {
      ...registry,
      receiver_institution_id: "unknown",
    },
  }, /REFERRAL_SQLITE_CONTEXT_MISMATCH/);
});

test("wrong sender MSP rejected", () => {
  reject({
    ledger: {
      ...ledger,
      senderHospitalId: "WrongMSP",
    },
  }, /REFERRAL_FABRIC_CONTEXT_MISMATCH/);
});

test("wrong receiver MSP rejected", () => {
  reject({
    ledger: {
      ...ledger,
      receiverHospitalId: "WrongMSP",
    },
  }, /REFERRAL_FABRIC_CONTEXT_MISMATCH/);
});

test("uncommitted registry rejected", () => {
  reject({
    registry: {
      ...registry,
      status: "pending_ledger",
    },
  }, /REFERRAL_NOT_COMMITTED/);
});

test("SQLite document hash mismatch rejected", () => {
  reject({
    registry: {
      ...registry,
      document_hash: "b".repeat(64),
    },
  }, /REFERRAL_TRUSTED_HASH_MISMATCH/);
});

test("Fabric document hash mismatch rejected", () => {
  reject({
    ledger: {
      ...ledger,
      recordHash: "b".repeat(64),
    },
  }, /REFERRAL_TRUSTED_HASH_MISMATCH/);
});

test("malformed expected hash rejected", () => {
  reject({
    expectedHash: "not-a-sha256",
  }, /INVALID_TRUSTED_REFERRAL_HASH/);
});

test("missing registry rejected", () => {
  reject({
    registry: null,
  }, /TRUSTED_REFERRAL_REGISTRY_UNAVAILABLE/);
});

test("missing ledger rejected", () => {
  reject({
    ledger: null,
  }, /TRUSTED_REFERRAL_LEDGER_UNAVAILABLE/);
});

test("unsupported MSP mapping rejected", () => {
  reject({
    context: {
      ...context,
      senderInstitutionId: "another_sender",
    },
  }, /UNSUPPORTED_INSTITUTION_MSP_MAPPING/);
});

test("input objects are not modified", () => {
  const originalContext = structuredClone(context);
  const originalRegistry = structuredClone(registry);
  const originalLedger = structuredClone(ledger);

  validate();

  assert.deepEqual(context, originalContext);
  assert.deepEqual(registry, originalRegistry);
  assert.deepEqual(ledger, originalLedger);
});
