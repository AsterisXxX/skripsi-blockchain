import "fake-indexeddb/auto";

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  saveInstitutionKey,
} from "../src/services/institutionKeyStorage.js";

import {
  encryptFHIRV2,
  decryptFHIRV2,
} from "../src/services/cryptoServiceV2.js";

import {
  resolveHistoricalReferralKey,
} from "../src/services/historicalReferralKeyResolver.js";

const user = {
  userId: "synthetic-historical-doctor",
  institutionId: "synthetic-org2-history",
  role: "org2",
};

const fhir = {
  resourceType: "Bundle",
  type: "collection",
  entry: [{
    resource: {
      resourceType: "Patient",
      id: "synthetic-history-patient",
    },
  }],
};

async function makeKey(keyId) {
  const keys = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const jwk = await crypto.subtle.exportKey(
    "jwk",
    keys.publicKey
  );

  const fingerprint = createHash("sha256")
    .update(Buffer.concat([
      Buffer.from([0x04]),
      Buffer.from(jwk.x, "base64url"),
      Buffer.from(jwk.y, "base64url"),
    ]))
    .digest("hex");

  return {
    keys,
    receiverKey: {
      institutionId: user.institutionId,
      keyId,
      version: 1,
      fingerprint,
    },
  };
}

async function makeEvidence() {
  const original = await makeKey(
    "synthetic-historical-key-001"
  );

  const encrypted = await encryptFHIRV2(
    fhir,
    original.keys.publicKey,
    original.receiverKey
  );

  return {
    ...original,
    verified: {
      status: "integrity_verified",
      verified: true,
      referralId: "REF-M15-HIST-001",
      ledgerHash: encrypted.documentHash,
      calculatedHash: encrypted.documentHash,
      payload: encrypted,
    },
  };
}

test(
  "M15 secure historical key resolver",
  async t => {
    const evidence = await makeEvidence();

    await t.test(
      "rejects malformed verified response before storage",
      async () => {
        await assert.rejects(
          resolveHistoricalReferralKey(user, {
            ...evidence.verified,
            verified: false,
          }),
          /Verified referral evidence invalid/
        );

        const databases = await indexedDB.databases();
        assert.equal(databases.length, 0);
      }
    );

    await t.test(
      "rejects tampered envelope before storage",
      async () => {
        const changed = structuredClone(evidence.verified);
        changed.payload.wrapIv =
          Buffer.alloc(12, 9).toString("base64");

        await assert.rejects(
          resolveHistoricalReferralKey(user, changed),
          /Historical v2 envelope hash mismatch/
        );

        const databases = await indexedDB.databases();
        assert.equal(databases.length, 0);
      }
    );

    await t.test(
      "rejects another receiver institution",
      async () => {
        const wrong = {
          ...user,
          institutionId: "another-institution",
        };

        await assert.rejects(
          resolveHistoricalReferralKey(
            wrong,
            evidence.verified
          ),
          /Historical receiver institution mismatch/
        );

        const databases = await indexedDB.databases();
        assert.equal(databases.length, 0);
      }
    );

    await t.test(
      "missing historical key fails closed",
      async () => {
        await assert.rejects(
          resolveHistoricalReferralKey(
            user,
            evidence.verified
          ),
          /Historical institutional private key unavailable/
        );
      }
    );

    await t.test(
      "matching stored private key decrypts referral",
      async () => {
        await saveInstitutionKey(
          user,
          evidence.receiverKey.keyId,
          evidence.keys
        );

        const resolved = await resolveHistoricalReferralKey(
          user,
          evidence.verified
        );

        assert.equal(
          resolved.privateKey.extractable,
          false
        );

        const output = await decryptFHIRV2(
          evidence.verified.payload,
          resolved.privateKey,
          resolved.documentHash,
          resolved.receiverKey
        );

        assert.deepEqual(output, fhir);
      }
    );

    await t.test(
      "different local key with matching ID is rejected",
      async () => {
        const replacement = await makeKey(
          "synthetic-historical-key-002"
        );

        await saveInstitutionKey(
          user,
          replacement.receiverKey.keyId,
          replacement.keys
        );

        const forgedEvidence =
          structuredClone(evidence.verified);

        forgedEvidence.payload.receiverKey.keyId =
          replacement.receiverKey.keyId;

        // The trusted ledger hash remains unchanged.
        await assert.rejects(
          resolveHistoricalReferralKey(
            user,
            forgedEvidence
          ),
          /Historical v2 envelope hash mismatch/
        );
      }
    );

    await t.test(
      "wrong role cannot resolve receiver private key",
      async () => {
        await assert.rejects(
          resolveHistoricalReferralKey(
            { ...user, role: "org1" },
            evidence.verified
          ),
          /Sesi penerima tidak valid/
        );
      }
    );
  }
);
