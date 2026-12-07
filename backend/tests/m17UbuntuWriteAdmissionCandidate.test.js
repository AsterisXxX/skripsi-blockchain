import test from "node:test";
import assert from "node:assert/strict";

import {
  evaluateUbuntuM17WriteAdmissionCandidate,
} from "../src/config/m17UbuntuWriteAdmissionCandidate.js";

const valid = {
  referralId: "M17SYNTHETIC001",
  patientId: "SYNTHETIC001",
  receiverId: "Org2MSP",
  documentHash: "a".repeat(64),
  timestamp: "2026-12-01T12:00:00.000Z",
  syntheticConfirmed: true,
};

test("valid metadata never authorizes live write", () => {
  const result =
    evaluateUbuntuM17WriteAdmissionCandidate(valid);

  assert.equal(
    result.status,
    "requires_independent_verification",
  );
  assert.equal(result.allowFabricSubmit, false);
  assert.equal(result.allowFabricRetry, false);
  assert.equal(result.allowRegistryCommit, false);
  assert.equal(Object.isFrozen(result), true);
});

test("missing synthetic confirmation is rejected", () => {
  const result =
    evaluateUbuntuM17WriteAdmissionCandidate({
      ...valid,
      syntheticConfirmed: false,
    });

  assert.equal(result.status, "rejected");
  assert.equal(result.allowFabricSubmit, false);
});

test("wrong receiver is rejected", () => {
  const result =
    evaluateUbuntuM17WriteAdmissionCandidate({
      ...valid,
      receiverId: "Org1MSP",
    });

  assert.equal(result.status, "rejected");
});

test("invalid hash and timestamp are rejected", () => {
  for (const change of [
    { documentHash: "INVALID" },
    { timestamp: "yesterday" },
  ]) {
    const result =
      evaluateUbuntuM17WriteAdmissionCandidate({
        ...valid,
        ...change,
      });

    assert.equal(result.status, "rejected");
    assert.equal(result.allowFabricSubmit, false);
  }
});

test("empty input fails closed", () => {
  const result =
    evaluateUbuntuM17WriteAdmissionCandidate();

  assert.equal(result.status, "rejected");
  assert.equal(result.allowFabricSubmit, false);
});
