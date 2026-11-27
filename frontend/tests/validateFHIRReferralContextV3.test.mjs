import test from "node:test";
import assert from "node:assert/strict";

import {
  validateFHIRReferralContextV3,
} from "../src/services/validateFHIRReferralContextV3.js";

const PATIENT_SYSTEM =
  "https://example.org/nexusmed/patient-id";

const REFERRAL_SYSTEM =
  "https://example.org/nexusmed/referral-id";

const context = {
  referralId: "REF-M15-SYNTH-001",
  patientId: "PAT-SYNTH-001",
  senderInstitutionId: "org1",
  receiverInstitutionId: "org2",
  targetDepartmentId: "poli_umum_org2",
};

function bundle() {
  return {
    resourceType: "Bundle",
    type: "collection",
    entry: [
      {
        resource: {
          resourceType: "Patient",
          identifier: [{
            system: PATIENT_SYSTEM,
            value: context.patientId,
          }],
        },
      },
      {
        resource: {
          resourceType: "ServiceRequest",
          identifier: [{
            system: REFERRAL_SYSTEM,
            value: context.referralId,
          }],
        },
      },
    ],
  };
}

function rejects(edit, pattern) {
  const value = bundle();
  edit(value);

  assert.throws(
    () => validateFHIRReferralContextV3(
      value,
      context
    ),
    pattern
  );
}

test("matching FHIR identifiers accepted", () => {
  assert.equal(
    validateFHIRReferralContextV3(
      bundle(),
      context
    ),
    true
  );
});

test("wrong patient identifier rejected", () => {
  rejects(value => {
    value.entry[0].resource.identifier[0].value =
      "PAT-SYNTH-OTHER";
  }, /FHIR_REFERRAL_CONTEXT_MISMATCH/);
});

test("wrong referral identifier rejected", () => {
  rejects(value => {
    value.entry[1].resource.identifier[0].value =
      "REF-SYNTH-OTHER";
  }, /FHIR_REFERRAL_CONTEXT_MISMATCH/);
});

test("missing Patient rejected", () => {
  rejects(value => {
    value.entry.shift();
  }, /FHIR_CONTEXT_RESOURCE_AMBIGUOUS/);
});

test("duplicate Patient rejected", () => {
  rejects(value => {
    value.entry.push(
      structuredClone(value.entry[0])
    );
  }, /FHIR_CONTEXT_RESOURCE_AMBIGUOUS/);
});

test("duplicate ServiceRequest rejected", () => {
  rejects(value => {
    value.entry.push(
      structuredClone(value.entry[1])
    );
  }, /FHIR_CONTEXT_RESOURCE_AMBIGUOUS/);
});

test("missing identifier rejected", () => {
  rejects(value => {
    delete value.entry[0].resource.identifier;
  }, /FHIR_CONTEXT_IDENTIFIER_MISSING/);
});

test("duplicate patient identifier rejected", () => {
  rejects(value => {
    value.entry[0].resource.identifier.push({
      system: PATIENT_SYSTEM,
      value: context.patientId,
    });
  }, /FHIR_CONTEXT_IDENTIFIER_AMBIGUOUS/);
});

test("invalid identifier rejected", () => {
  rejects(value => {
    value.entry[1].resource.identifier[0].value =
      "REF WITH SPACES";
  }, /FHIR_CONTEXT_IDENTIFIER_INVALID/);
});

test("incorrect identifier system rejected", () => {
  rejects(value => {
    value.entry[1].resource.identifier[0].system =
      "https://example.org/wrong-system";
  }, /FHIR_CONTEXT_IDENTIFIER_AMBIGUOUS/);
});

test("invalid Bundle rejected", () => {
  assert.throws(
    () => validateFHIRReferralContextV3(
      { resourceType: "Patient" },
      context
    ),
    /FHIR_CONTEXT_BUNDLE_INVALID/
  );
});

test("invalid context rejected first", () => {
  assert.throws(
    () => validateFHIRReferralContextV3(
      bundle(),
      {
        ...context,
        patientId: "INVALID PATIENT",
      }
    ),
    /INVALID_REFERRAL_CONTEXT_patientId/
  );
});

test("input Bundle and context are not modified", () => {
  const input = bundle();
  const originalBundle = structuredClone(input);
  const originalContext = structuredClone(context);

  validateFHIRReferralContextV3(input, context);

  assert.deepEqual(input, originalBundle);
  assert.deepEqual(context, originalContext);
});

test("FHIR entry order does not matter", () => {
  const input = bundle();
  input.entry.reverse();

  assert.equal(
    validateFHIRReferralContextV3(input, context),
    true
  );
});
