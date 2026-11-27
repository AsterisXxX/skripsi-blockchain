import "fake-indexeddb/auto";

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  encryptFHIR,
} from "../src/services/cryptoService.js";

import {
  encryptFHIRV2,
} from "../src/services/cryptoServiceV2.js";

import {
  saveInstitutionKey,
} from "../src/services/institutionKeyStorage.js";

import {
  decryptVerifiedReferral,
} from "../src/services/decryptVerifiedReferral.js";

const user = {
  role: "org2",
  userId: "synthetic-dispatch-doctor",
  institutionId: "synthetic-dispatch-org2",
};

const fhir = {
  resourceType: "Bundle",
  type: "collection",
  entry: [{
    resource: {
      resourceType: "Patient",
      id: "synthetic-dispatch-patient",
    },
  }],
};

function evidence(payload, referralId) {
  return {
    status: "integrity_verified",
    verified: true,
    referralId,
    ledgerHash: payload.documentHash,
    calculatedHash: payload.documentHash,
    payload,
  };
}

async function newKeys() {
  return crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );
}

async function v2Fixture() {
  const keys = await newKeys();

  const jwk = await crypto.subtle.exportKey(
    "jwk",
    keys.publicKey
  );

  const fingerprint = createHash("sha256")
    .update(Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x, "base64url"),
      Buffer.from(jwk.y, "base64url"),
    ]))
    .digest("hex");

  const receiverKey = {
    institutionId: user.institutionId,
    keyId: "synthetic-dispatch-key-001",
    version: 1,
    fingerprint,
  };

  const encrypted = await encryptFHIRV2(
    fhir,
    keys.publicKey,
    receiverKey
  );

  return {
    keys,
    receiverKey,
    verified: evidence(encrypted, "REF-DISPATCH-V2"),
  };
}

test("M15 verified referral version dispatch", async t => {
  const legacyKeys = await newKeys();
  const legacyPayload = await encryptFHIR(
    fhir,
    legacyKeys.publicKey
  );
  const legacyEvidence = evidence(
    legacyPayload,
    "REF-DISPATCH-V1"
  );

  const v2 = await v2Fixture();

  await t.test(
    "v1 decrypt uses unchanged legacy crypto",
    async () => {
      const result = await decryptVerifiedReferral(
        user,
        legacyEvidence,
        { legacyPrivateKey: legacyKeys.privateKey }
      );

      assert.deepEqual(result, fhir);
    }
  );

  await t.test(
    "v1 missing private key fails closed",
    async () => {
      await assert.rejects(
        decryptVerifiedReferral(user, legacyEvidence),
        /Legacy receiver private key unavailable/
      );
    }
  );

  await t.test(
    "v2 missing historical key fails closed",
    async () => {
      await assert.rejects(
        decryptVerifiedReferral(user, v2.verified),
        /Historical institutional private key unavailable/
      );
    }
  );

  await t.test(
    "v2 resolves historical IndexedDB key and decrypts",
    async () => {
      await saveInstitutionKey(
        user,
        v2.receiverKey.keyId,
        v2.keys
      );

      const result = await decryptVerifiedReferral(
        user,
        v2.verified
      );

      assert.deepEqual(result, fhir);
    }
  );

  await t.test(
    "v2 altered wrapping metadata rejected",
    async () => {
      const changed = structuredClone(v2.verified);

      changed.payload.wrapIv =
        Buffer.alloc(12, 9).toString("base64");

      await assert.rejects(
        decryptVerifiedReferral(user, changed),
        /Historical v2 envelope hash mismatch/
      );
    }
  );

  await t.test(
    "untrusted document hash rejected",
    async () => {
      await assert.rejects(
        decryptVerifiedReferral(
          user,
          {
            ...v2.verified,
            ledgerHash: "0".repeat(64),
          }
        ),
        /Verified referral evidence invalid/
      );
    }
  );

  await t.test(
    "unsupported version rejected",
    async () => {
      const changed = structuredClone(v2.verified);
      changed.payload.version = 99;

      await assert.rejects(
        decryptVerifiedReferral(user, changed),
        /Unsupported referral envelope version/
      );
    }
  );

  await t.test(
    "wrong role rejected before private-key resolution",
    async () => {
      await assert.rejects(
        decryptVerifiedReferral(
          { ...user, role: "org1" },
          v2.verified
        ),
        /Sesi penerima tidak valid/
      );
    }
  );
});
