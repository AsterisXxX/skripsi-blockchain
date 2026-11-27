import test from "node:test";
import assert from "node:assert/strict";

import {
  prepareOrg1ReferralContextV3,
} from "../src/services/prepareOrg1ReferralContextV3.js";

const user = {
  role: "org1",
  userId: "synthetic-sender",
  institutionId: "org1",
};

const receiverKey = {
  mode: "registry",
  role: "org1",
  institutionId: "org2",
  keyId: "synthetic-receiver-key",
  version: 1,
  fingerprint: "a".repeat(64),
};

const referralId = "REF-M15-SYNTH-001";
const patientId = "PAT-SYNTH-001";
const targetDepartmentId = "poli_umum_org2";

function fhir() {
  return {
    resourceType: "Bundle",
    type: "collection",
    entry: [
      {
        resource: {
          resourceType: "Patient",
          identifier: [{
            system:
              "https://example.org/nexusmed/patient-id",
            value: patientId,
          }],
        },
      },
      {
        resource: {
          resourceType: "ServiceRequest",
          identifier: [{
            system:
              "https://example.org/nexusmed/referral-id",
            value: referralId,
          }],
        },
      },
    ],
  };
}

function input() {
  return {
    user,
    fhir: fhir(),
    referralId,
    patientId,
    targetDepartmentId,
    selectedDepartment: {
      id: targetDepartmentId,
      name: "Poli Umum",
    },
    receiverKey,
  };
}

function reject(patch, message) {
  assert.throws(
    () => prepareOrg1ReferralContextV3({
      ...input(),
      ...patch,
    }),
    message
  );
}

test("valid synthetic Org1 context accepted", () => {
  const result = prepareOrg1ReferralContextV3(input());

  assert.equal(result.context.referralId, referralId);
  assert.equal(result.context.patientId, patientId);
  assert.equal(
    result.context.targetDepartmentId,
    targetDepartmentId
  );
  assert.equal(
    result.receiverKey.keyId,
    receiverKey.keyId
  );
});

test("wrong sender role rejected", () => {
  reject({
    user: { ...user, role: "org2" },
  }, /INVALID_V3_SENDER_SESSION/);
});

test("wrong sender institution rejected", () => {
  reject({
    user: { ...user, institutionId: "org2" },
  }, /INVALID_V3_SENDER_SESSION/);
});

test("missing sender identity rejected", () => {
  reject({
    user: { ...user, userId: "" },
  }, /INVALID_V3_SENDER_SESSION/);
});

test("department mismatch rejected", () => {
  reject({
    targetDepartmentId: "poli_lain_org2",
  }, /INVALID_V3_SELECTED_DEPARTMENT/);
});

test("non-registry receiver rejected", () => {
  reject({
    receiverKey: {
      ...receiverKey,
      mode: "demo",
    },
  }, /INVALID_V3_RECEIVER_REGISTRY/);
});

test("wrong receiver institution rejected", () => {
  reject({
    receiverKey: {
      ...receiverKey,
      institutionId: "org1",
    },
  }, /INVALID_V3_RECEIVER_REGISTRY/);
});

test("FHIR referral mismatch rejected", () => {
  reject({
    referralId: "REF-M15-OTHER",
  }, /FHIR_REFERRAL_CONTEXT_MISMATCH/);
});

test("FHIR patient mismatch rejected", () => {
  reject({
    patientId: "PAT-SYNTH-OTHER",
  }, /FHIR_REFERRAL_CONTEXT_MISMATCH/);
});

test("malformed receiver fingerprint rejected", () => {
  reject({
    receiverKey: {
      ...receiverKey,
      fingerprint: "invalid",
    },
  }, /INVALID_V3_RECEIVER_KEY_IDENTITY/);
});

test("missing receiver key ID rejected", () => {
  reject({
    receiverKey: {
      ...receiverKey,
      keyId: null,
    },
  }, /INVALID_V3_RECEIVER_KEY_IDENTITY/);
});

test("preflight does not mutate input", () => {
  const value = input();
  const original = structuredClone(value);

  prepareOrg1ReferralContextV3(value);

  assert.deepEqual(value, original);
});
