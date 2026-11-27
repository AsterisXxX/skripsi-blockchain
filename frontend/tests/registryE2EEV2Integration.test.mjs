import "fake-indexeddb/auto";

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  resolveSessionKeys,
} from "../src/services/sessionKeyResolver.js";

import {
  saveInstitutionKey,
  loadInstitutionKey,
} from "../src/services/institutionKeyStorage.js";

import {
  encryptFHIRV2,
  decryptFHIRV2,
} from "../src/services/cryptoServiceV2.js";

import {
  calculateReferralDocumentHash,
  verifyReferralDocumentHash,
} from "../../backend/src/services/versionedReferralIntegrity.js";

const institutionId = "synthetic-org2-m15";

const sender = {
  role: "org1",
  userId: "synthetic-sender-m15",
  institutionId: "synthetic-org1-m15",
};

const receiver = {
  role: "org2",
  userId: "synthetic-receiver-m15",
  institutionId,
};

const fhir = {
  resourceType: "Bundle",
  type: "collection",
  entry: [
    {
      resource: {
        resourceType: "Patient",
        id: "synthetic-patient-m15",
        name: [{ text: "Pasien Sintetis" }],
      },
    },
  ],
};

async function generateRegistryEntry(keyId, version) {
  const keys = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const publicKeyJwk = await crypto.subtle.exportKey(
    "jwk",
    keys.publicKey
  );

  const point = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(publicKeyJwk.x, "base64url"),
    Buffer.from(publicKeyJwk.y, "base64url"),
  ]);

  const fingerprint = createHash("sha256")
    .update(point)
    .digest("hex");

  return {
    keys,
    metadata: {
      institutionId,
      keyId,
      version,
      fingerprint,
      publicKeyJwk,
    },
  };
}

const originalFetch = globalThis.fetch;

test(
  "M15 synthetic registry-to-IndexedDB E2EE v2",
  async t => {
    const original = await generateRegistryEntry(
      "synthetic-key-v1",
      1
    );

    let active = original.metadata;

    globalThis.fetch = async (url, options) => {
      assert.equal(
        url,
        `/api/keys/institutions/${institutionId}/active`
      );

      assert.equal(options.method, "GET");
      assert.equal(options.credentials, "include");

      return {
        ok: true,
        status: 200,
        json: async () => structuredClone(active),
      };
    };

    try {
      let senderSession;
      let encrypted;

      await t.test(
        "1. Org1 resolves trusted public key without IndexedDB",
        async () => {
          senderSession = await resolveSessionKeys(
            sender,
            { receiverInstitutionId: institutionId }
          );

          assert.equal(senderSession.role, "org1");
          assert.equal(senderSession.privateKey, null);
          assert.equal(
            senderSession.keyId,
            original.metadata.keyId
          );
          assert.equal(senderSession.version, 1);
          assert.equal(senderSession.publicKey.extractable, false);
          assert.equal(senderSession.publicKeyJwk.kty, "EC");
          assert.equal(
            senderSession.fingerprint,
            original.metadata.fingerprint
          );

          const databases = await indexedDB.databases();
          assert.equal(databases.length, 0);
        }
      );

      await t.test(
        "2. Org2 missing private key fails closed",
        async () => {
          await assert.rejects(
            resolveSessionKeys(receiver),
            /Private key terdaftar tidak tersedia/
          );
        }
      );

      await t.test(
        "3. Store non-extractable Org2 key in fake IndexedDB",
        async () => {
          await saveInstitutionKey(
            receiver,
            original.metadata.keyId,
            original.keys
          );

          const stored = await loadInstitutionKey(
            receiver,
            original.metadata.keyId
          );

          assert.equal(stored.keyId, original.metadata.keyId);
          assert.equal(
            stored.keys.privateKey.extractable,
            false
          );
        }
      );

      await t.test(
        "4. Org1 encrypts using resolved registry identity",
        async () => {
          const receiverKey = {
            institutionId: senderSession.institutionId,
            keyId: senderSession.keyId,
            version: senderSession.version,
            fingerprint: senderSession.fingerprint,
          };

          encrypted = await encryptFHIRV2(
            fhir,
            senderSession.publicKeyJwk,
            receiverKey
          );

          assert.equal(encrypted.version, 2);

          const verification = verifyReferralDocumentHash(
            encrypted,
            encrypted.documentHash
          );

          assert.equal(verification.verified, true);

          assert.equal(
            encrypted.documentHash,
            calculateReferralDocumentHash(encrypted)
          );
        }
      );

      await t.test(
        "5. Org2 resolves key and decrypts real E2EE v2",
        async () => {
          const receiverSession =
            await resolveSessionKeys(receiver);

          const trustedReceiverKey = {
            institutionId: receiverSession.institutionId,
            keyId: receiverSession.keyId,
            version: receiverSession.version,
            fingerprint: receiverSession.fingerprint,
          };

          const result = await decryptFHIRV2(
            encrypted,
            receiverSession.privateKey,
            encrypted.documentHash,
            trustedReceiverKey
          );

          assert.deepEqual(result, fhir);
          assert.equal(
            receiverSession.privateKey.extractable,
            false
          );
        }
      );

      await t.test(
        "6. Wrong private key cannot decrypt",
        async () => {
          const wrong = await generateRegistryEntry(
            "wrong-key",
            99
          );

          await assert.rejects(
            decryptFHIRV2(
              encrypted,
              wrong.keys.privateKey,
              encrypted.documentHash,
              encrypted.receiverKey
            )
          );
        }
      );

      await t.test(
        "7. Key rotation without local new key fails closed",
        async () => {
          const rotated = await generateRegistryEntry(
            "synthetic-key-v2",
            2
          );

          active = rotated.metadata;

          await assert.rejects(
            resolveSessionKeys(receiver),
            /Private key terdaftar tidak tersedia/
          );

          // Old key remains stored under its original keyId.
          const historical = await loadInstitutionKey(
            receiver,
            original.metadata.keyId
          );

          assert.ok(historical);
          assert.equal(
            historical.keys.privateKey.extractable,
            false
          );
        }
      );

      await t.test(
        "8. Historical v2 decrypts with explicitly selected old key",
        async () => {
          const historical = await loadInstitutionKey(
            receiver,
            encrypted.receiverKey.keyId
          );

          assert.ok(historical);

          const result = await decryptFHIRV2(
            encrypted,
            historical.keys.privateKey,
            encrypted.documentHash,
            encrypted.receiverKey
          );

          assert.deepEqual(result, fhir);
        }
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
);
