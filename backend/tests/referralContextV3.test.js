import test from "node:test";
import assert from "node:assert/strict";

import {
  canonicalReferralContextV3,
} from "../src/services/referralContextV3.js";

const valid = {
  referralId: "REF-M15-001",
  patientId: "PAT-SYNTH-001",
  senderInstitutionId: "org1",
  receiverInstitutionId: "org2",
  targetDepartmentId: "poli_umum_org2",
};

test("context v3 is deterministic", () => {
  const first = canonicalReferralContextV3(valid);
  const second = canonicalReferralContextV3(valid);

  assert.equal(first, second);
  assert.ok(
    first.startsWith("NexusMed-ReferralContext-v3\n")
  );
});

test("property insertion order does not matter", () => {
  const reordered = Object.fromEntries(
    Object.entries(valid).reverse()
  );

  assert.equal(
    canonicalReferralContextV3(valid),
    canonicalReferralContextV3(reordered)
  );
});

for (const field of Object.keys(valid)) {
  test(`changing ${field} changes canonical context`, () => {
    const changed = {
      ...valid,
      [field]: valid[field] + "-different",
    };

    assert.notEqual(
      canonicalReferralContextV3(valid),
      canonicalReferralContextV3(changed)
    );
  });
}

test("missing field rejected", () => {
  const changed = { ...valid };
  delete changed.patientId;

  assert.throws(
    () => canonicalReferralContextV3(changed),
    /INVALID_REFERRAL_CONTEXT_FIELDS/
  );
});

test("unexpected field rejected", () => {
  assert.throws(
    () => canonicalReferralContextV3({
      ...valid,
      extra: "unauthenticated",
    }),
    /INVALID_REFERRAL_CONTEXT_FIELDS/
  );
});

test("invalid identifier rejected", () => {
  assert.throws(
    () => canonicalReferralContextV3({
      ...valid,
      referralId: "REF WITH SPACES",
    }),
    /INVALID_REFERRAL_CONTEXT_referralId/
  );
});

test("intra-institution referral rejected", () => {
  assert.throws(
    () => canonicalReferralContextV3({
      ...valid,
      receiverInstitutionId: "org1",
    }),
    /INTRA_INSTITUTION_REFERRAL/
  );
});

test("input is not mutated", () => {
  const original = structuredClone(valid);

  canonicalReferralContextV3(valid);

  assert.deepEqual(valid, original);
});

test("non-object context rejected", () => {
  assert.throws(
    () => canonicalReferralContextV3(null),
    /INVALID_REFERRAL_CONTEXT/
  );
});
