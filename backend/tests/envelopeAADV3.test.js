import test from "node:test";
import assert from "node:assert/strict";

import {
  canonicalEnvelopeAADV3,
  encodeEnvelopeAADV3,
} from "../src/services/envelopeAADV3.js";

const context = {
  referralId: "REF-SYNTH-001",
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

function aad(changes = {}) {
  return canonicalEnvelopeAADV3({
    purpose: "content",
    context,
    receiverKey,
    ...changes,
  });
}

test("AAD v3 is deterministic", () => {
  assert.equal(aad(), aad());
  assert.match(aad(), /^NexusMed-AAD-v3\n/);
});

test("AAD v3 returns UTF-8 bytes", () => {
  const encoded = encodeEnvelopeAADV3({
    purpose: "content",
    context,
    receiverKey,
  });

  assert.deepEqual(
    encoded,
    new TextEncoder().encode(aad())
  );
});

test("content and wrap domains are distinct", () => {
  assert.notEqual(
    aad(),
    aad({ purpose: "wrap" })
  );
});

test("property insertion order is irrelevant", () => {
  const reorderedContext = Object.fromEntries(
    Object.entries(context).reverse()
  );

  const reorderedKey = Object.fromEntries(
    Object.entries(receiverKey).reverse()
  );

  assert.equal(
    aad(),
    aad({
      context: reorderedContext,
      receiverKey: reorderedKey,
    })
  );
});

for (const field of Object.keys(context)) {
  test(`changing ${field} changes AAD`, () => {
    const changed = {
      ...context,
      [field]: context[field] + "-other",
    };

    if (field === "receiverInstitutionId") {
      assert.throws(
        () => aad({ context: changed }),
        /V3_AAD_RECEIVER_CONTEXT_MISMATCH/
      );
    } else {
      assert.notEqual(
        aad(),
        aad({ context: changed })
      );
    }
  });
}

for (const field of [
  "keyId",
  "version",
  "fingerprint",
]) {
  test(`changing receiver ${field} changes AAD`, () => {
    const changed = {
      ...receiverKey,
      [field]:
        field === "version"
          ? 2
          : field === "fingerprint"
            ? "b".repeat(64)
            : "synthetic-key-002",
    };

    assert.notEqual(
      aad(),
      aad({ receiverKey: changed })
    );
  });
}

test("receiver institution mismatch rejected", () => {
  assert.throws(
    () => aad({
      receiverKey: {
        ...receiverKey,
        institutionId: "org1",
      },
    }),
    /V3_AAD_RECEIVER_CONTEXT_MISMATCH/
  );
});

test("invalid purpose rejected", () => {
  assert.throws(
    () => aad({ purpose: "other" }),
    /INVALID_V3_AAD_PURPOSE/
  );
});

test("unexpected receiver key field rejected", () => {
  assert.throws(
    () => aad({
      receiverKey: {
        ...receiverKey,
        privateKey: "SHOULD-NOT-BE-HERE",
      },
    }),
    /INVALID_V3_RECEIVER_KEY_FIELDS/
  );
});

test("malformed receiver fingerprint rejected", () => {
  assert.throws(
    () => aad({
      receiverKey: {
        ...receiverKey,
        fingerprint: "invalid",
      },
    }),
    /INVALID_V3_RECEIVER_KEY_IDENTITY/
  );
});

test("null receiver key ID rejected", () => {
  assert.throws(
    () => aad({
      receiverKey: {
        ...receiverKey,
        keyId: null,
      },
    }),
    /INVALID_V3_RECEIVER_KEY_IDENTITY/
  );
});

test("null receiver institution ID rejected", () => {
  assert.throws(
    () => aad({
      receiverKey: {
        ...receiverKey,
        institutionId: null,
      },
    }),
    /INVALID_V3_RECEIVER_KEY_IDENTITY/
  );
});

test("null fingerprint rejected", () => {
  assert.throws(
    () => aad({
      receiverKey: {
        ...receiverKey,
        fingerprint: null,
      },
    }),
    /INVALID_V3_RECEIVER_KEY_IDENTITY/
  );
});

test("numeric fingerprint rejected", () => {
  assert.throws(
    () => aad({
      receiverKey: {
        ...receiverKey,
        fingerprint: 123,
      },
    }),
    /INVALID_V3_RECEIVER_KEY_IDENTITY/
  );
});

test("coercible object fingerprint rejected", () => {
  const fakeFingerprint = {
    toString() {
      return "a".repeat(64);
    },
  };

  assert.throws(
    () => aad({
      receiverKey: {
        ...receiverKey,
        fingerprint: fakeFingerprint,
      },
    }),
    /INVALID_V3_RECEIVER_KEY_IDENTITY/
  );
});

test("missing patient context rejected", () => {
  const broken = { ...context };
  delete broken.patientId;

  assert.throws(
    () => aad({ context: broken }),
    /INVALID_REFERRAL_CONTEXT_FIELDS/
  );
});
