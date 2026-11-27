import test from "node:test";
import assert from "node:assert/strict";

import {
  canonicalReferralContextV3 as frontendContext,
} from "../src/services/referralContextV3.js";

import {
  canonicalEnvelopeAADV3 as frontendAAD,
  encodeEnvelopeAADV3 as frontendBytes,
} from "../src/services/envelopeAADV3.js";

import {
  canonicalReferralContextV3 as backendContext,
} from "../../backend/src/services/referralContextV3.js";

import {
  canonicalEnvelopeAADV3 as backendAAD,
  encodeEnvelopeAADV3 as backendBytes,
} from "../../backend/src/services/envelopeAADV3.js";

const context = {
  referralId: "REF-M15-SYNTH-001",
  patientId: "PAT-SYNTH-001",
  senderInstitutionId: "org1",
  receiverInstitutionId: "org2",
  targetDepartmentId: "poli_umum_org2",
};

const receiverKey = {
  institutionId: "org2",
  keyId: "synthetic-key-001",
  version: 1,
  fingerprint: "a".repeat(64),
};

const input = (purpose = "content") => ({
  purpose,
  context,
  receiverKey,
});

function equalAAD(value) {
  assert.equal(
    frontendAAD(value),
    backendAAD(value)
  );

  assert.deepEqual(
    frontendBytes(value),
    backendBytes(value)
  );

  assert.deepEqual(
    frontendBytes(value),
    new TextEncoder().encode(frontendAAD(value))
  );
}

test("context canonicalization matches across runtimes", () => {
  assert.equal(
    frontendContext(context),
    backendContext(context)
  );
});

test("content AAD text and bytes match", () => {
  equalAAD(input("content"));
});

test("wrap AAD text and bytes match", () => {
  equalAAD(input("wrap"));
});

test("content and wrap domains remain distinct", () => {
  assert.notEqual(
    frontendAAD(input("content")),
    frontendAAD(input("wrap"))
  );
});

test("property insertion order is deterministic", () => {
  const reordered = {
    purpose: "content",
    context: Object.fromEntries(
      Object.entries(context).reverse()
    ),
    receiverKey: Object.fromEntries(
      Object.entries(receiverKey).reverse()
    ),
  };

  equalAAD(reordered);

  assert.equal(
    frontendAAD(reordered),
    frontendAAD(input())
  );
});

for (const field of Object.keys(context)) {
  test(`context mutation parity: ${field}`, () => {
    const changedContext = {
      ...context,
      [field]: context[field] + "-changed",
    };

    const changedKey = {
      ...receiverKey,
    };

    if (field === "receiverInstitutionId") {
      changedKey.institutionId =
        changedContext.receiverInstitutionId;
    }

    const modified = {
      purpose: "content",
      context: changedContext,
      receiverKey: changedKey,
    };

    equalAAD(modified);

    assert.notEqual(
      frontendAAD(input()),
      frontendAAD(modified)
    );
  });
}

for (const field of [
  "keyId",
  "version",
  "fingerprint",
]) {
  test(`receiver key mutation parity: ${field}`, () => {
    const changedKey = {
      ...receiverKey,
      [field]:
        field === "version"
          ? 2
          : field === "fingerprint"
            ? "b".repeat(64)
            : "synthetic-key-002",
    };

    const modified = {
      ...input(),
      receiverKey: changedKey,
    };

    equalAAD(modified);

    assert.notEqual(
      frontendAAD(input()),
      frontendAAD(modified)
    );
  });
}

test("both reject mismatched receiver institution", () => {
  const invalid = {
    ...input(),
    receiverKey: {
      ...receiverKey,
      institutionId: "org1",
    },
  };

  assert.throws(
    () => frontendAAD(invalid),
    /V3_AAD_RECEIVER_CONTEXT_MISMATCH/
  );

  assert.throws(
    () => backendAAD(invalid),
    /V3_AAD_RECEIVER_CONTEXT_MISMATCH/
  );
});

test("both reject missing patient context", () => {
  const invalidContext = { ...context };
  delete invalidContext.patientId;

  const invalid = {
    ...input(),
    context: invalidContext,
  };

  assert.throws(
    () => frontendAAD(invalid),
    /INVALID_REFERRAL_CONTEXT_FIELDS/
  );

  assert.throws(
    () => backendAAD(invalid),
    /INVALID_REFERRAL_CONTEXT_FIELDS/
  );
});

test("both reject unexpected receiver metadata", () => {
  const invalid = {
    ...input(),
    receiverKey: {
      ...receiverKey,
      unexpected: true,
    },
  };

  assert.throws(
    () => frontendAAD(invalid),
    /INVALID_V3_RECEIVER_KEY_FIELDS/
  );

  assert.throws(
    () => backendAAD(invalid),
    /INVALID_V3_RECEIVER_KEY_FIELDS/
  );
});

test("both reject unsupported AAD purpose", () => {
  const invalid = input("unsupported");

  assert.throws(
    () => frontendAAD(invalid),
    /INVALID_V3_AAD_PURPOSE/
  );

  assert.throws(
    () => backendAAD(invalid),
    /INVALID_V3_AAD_PURPOSE/
  );
});
