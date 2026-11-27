import test from "node:test";
import assert from "node:assert/strict";

import {
  deriveReferralContextV3,
} from "../src/services/deriveReferralContextV3.js";

const HASH = "a".repeat(64);

const registry = {
  referral_id: "REF-M15-V3-001",
  sender_institution_id: "org1",
  receiver_institution_id: "org2",
  target_department_id: "poli_umum_org2",
  document_hash: HASH,
  status: "committed",
};

const ledger = {
  referralId: "REF-M15-V3-001",
  patientId: "PAT-SYNTH-001",
  senderHospitalId: "Org1MSP",
  receiverHospitalId: "Org2MSP",
  recordHash: HASH,
};

function derive(changes = {}) {
  return deriveReferralContextV3({
    referralId: "REF-M15-V3-001",
    registry,
    ledger,
    verifiedEnvelopeHash: HASH,
    ...changes,
  });
}

test("builds context from trusted input records", () => {
  const result = derive();

  assert.deepEqual(result.context, {
    referralId: "REF-M15-V3-001",
    patientId: "PAT-SYNTH-001",
    senderInstitutionId: "org1",
    receiverInstitutionId: "org2",
    targetDepartmentId: "poli_umum_org2",
  });

  assert.equal(result.documentHash, HASH);
  assert.match(
    result.canonical,
    /^NexusMed-ReferralContext-v3\n/
  );
});

test("requested ID cannot select unrelated SQLite record", () => {
  assert.throws(
    () => derive({ referralId: "REF-OTHER" }),
    /REFERRAL_SQLITE_CONTEXT_MISMATCH/
  );
});

test("mismatched Fabric referral ID rejected", () => {
  assert.throws(
    () => derive({
      ledger: { ...ledger, referralId: "REF-OTHER" },
    }),
    /REFERRAL_FABRIC_CONTEXT_MISMATCH/
  );
});

test("changed patient ID changes derived context", () => {
  const changed = derive({
    ledger: {
      ...ledger,
      patientId: "PAT-SYNTH-002",
    },
  });

  assert.notEqual(
    derive().canonical,
    changed.canonical
  );
});

test("different department changes derived context", () => {
  const changed = derive({
    registry: {
      ...registry,
      target_department_id: "poli_lain_org2",
    },
  });

  assert.notEqual(
    derive().canonical,
    changed.canonical
  );
});

test("Fabric sender MSP mismatch rejected", () => {
  assert.throws(
    () => derive({
      ledger: {
        ...ledger,
        senderHospitalId: "WrongMSP",
      },
    }),
    /REFERRAL_FABRIC_CONTEXT_MISMATCH/
  );
});

test("Fabric receiver MSP mismatch rejected", () => {
  assert.throws(
    () => derive({
      ledger: {
        ...ledger,
        receiverHospitalId: "WrongMSP",
      },
    }),
    /REFERRAL_FABRIC_CONTEXT_MISMATCH/
  );
});

test("uncommitted record rejected", () => {
  assert.throws(
    () => derive({
      registry: {
        ...registry,
        status: "pending_storage",
      },
    }),
    /REFERRAL_NOT_COMMITTED/
  );
});

test("SQLite hash mismatch rejected", () => {
  assert.throws(
    () => derive({
      registry: {
        ...registry,
        document_hash: "b".repeat(64),
      },
    }),
    /REFERRAL_TRUSTED_HASH_MISMATCH/
  );
});

test("Fabric hash mismatch rejected", () => {
  assert.throws(
    () => derive({
      ledger: {
        ...ledger,
        recordHash: "b".repeat(64),
      },
    }),
    /REFERRAL_TRUSTED_HASH_MISMATCH/
  );
});

test("invalid requested ID rejected", () => {
  assert.throws(
    () => derive({ referralId: "invalid id!" }),
    /INVALID_REQUESTED_REFERRAL_ID/
  );
});

test("missing trusted records rejected", () => {
  assert.throws(
    () => derive({ registry: null }),
    /REFERRAL_REGISTRY_UNAVAILABLE/
  );

  assert.throws(
    () => derive({ ledger: null }),
    /REFERRAL_LEDGER_UNAVAILABLE/
  );
});

test("malformed trusted hash rejected", () => {
  assert.throws(
    () => derive({
      verifiedEnvelopeHash: "not-a-hash",
    }),
    /INVALID_TRUSTED_REFERRAL_HASH/
  );
});

test("does not mutate input records", () => {
  const beforeRegistry = structuredClone(registry);
  const beforeLedger = structuredClone(ledger);

  derive();

  assert.deepEqual(registry, beforeRegistry);
  assert.deepEqual(ledger, beforeLedger);
});
