import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";

import {
  encryptFHIRV2,
  decryptFHIRV2,
} from "../src/services/cryptoServiceV2.js";

import {
  calculateEnvelopeV2Hash,
} from "../src/services/envelopeIntegrity.js";

import {
  calculateEnvelopeV2Hash as backendHash,
} from "../../backend/src/services/envelopeIntegrity.js";

const fhir = {
  resourceType: "Bundle",
  type: "collection",
  entry: [{
    resource: {
      resourceType: "Patient",
      id: "synthetic-patient-v2",
    },
  }],
};

function fingerprint(jwk) {
  return createHash("sha256")
    .update(Buffer.concat([
      Buffer.from([0x04]),
      Buffer.from(jwk.x, "base64url"),
      Buffer.from(jwk.y, "base64url"),
    ]))
    .digest("hex");
}

async function fixture() {
  const keys = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const jwk = await crypto.subtle.exportKey(
    "jwk",
    keys.publicKey
  );

  const receiverKey = {
    institutionId: "org2",
    keyId: "synthetic-institution-key-v1",
    version: 1,
    fingerprint: fingerprint(jwk),
  };

  const encrypted = await encryptFHIRV2(
    fhir,
    keys.publicKey,
    receiverKey
  );

  return { keys, receiverKey, encrypted };
}

async function refreshHash(envelope) {
  const { documentHash: _documentHash, ...content } = envelope;

  envelope.documentHash =
    await calculateEnvelopeV2Hash(content);
}

test("v2 real encrypt/decrypt roundtrip succeeds", async () => {
  const { keys, receiverKey, encrypted } = await fixture();

  const result = await decryptFHIRV2(
    encrypted,
    keys.privateKey,
    encrypted.documentHash,
    receiverKey
  );

  assert.deepEqual(result, fhir);
  assert.equal(encrypted.version, 2);
  assert.equal(keys.privateKey.extractable, false);
});

test("v2 frontend and backend hashes match", async () => {
  const { encrypted } = await fixture();

  const { documentHash, ...content } = encrypted;

  assert.equal(
    documentHash,
    await calculateEnvelopeV2Hash(content)
  );

  assert.equal(
    documentHash,
    backendHash(content)
  );
});

test("v2 wrong private key rejected", async () => {
  const { encrypted, receiverKey } = await fixture();

  const wrong = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  await assert.rejects(
    decryptFHIRV2(
      encrypted,
      wrong.privateKey,
      encrypted.documentHash,
      receiverKey
    )
  );
});

test("v2 forged receiver key rejected even with new hash", async () => {
  const { keys, encrypted } = await fixture();
  const changed = structuredClone(encrypted);

  changed.receiverKey.keyId = "forged-key";
  await refreshHash(changed);

  // Supplied trusted receiver identity is the original.
  await assert.rejects(
    decryptFHIRV2(
      changed,
      keys.privateKey,
      changed.documentHash,
      encrypted.receiverKey
    ),
    /Receiver key identity mismatch/
  );
});

test("v2 content AAD mismatch causes authentication failure", async () => {
  const { keys, encrypted } = await fixture();
  const changed = structuredClone(encrypted);

  changed.receiverKey.keyId = "forged-key";
  await refreshHash(changed);

  // Deliberately use altered context to reach AES-GCM.
  // A new hash alone cannot forge the authentication tag.
  await assert.rejects(
    decryptFHIRV2(
      changed,
      keys.privateKey,
      changed.documentHash,
      changed.receiverKey
    )
  );
});

test("v2 wrapping ciphertext tamper rejected", async () => {
  const { keys, encrypted, receiverKey } = await fixture();
  const changed = structuredClone(encrypted);

  changed.wrappedKey =
    Buffer.alloc(48, 9).toString("base64");

  await refreshHash(changed);

  await assert.rejects(
    decryptFHIRV2(
      changed,
      keys.privateKey,
      changed.documentHash,
      receiverKey
    )
  );
});

test("v2 ciphertext tamper rejected after hash recomputation", async () => {
  const { keys, encrypted, receiverKey } = await fixture();
  const changed = structuredClone(encrypted);

  changed.ciphertext =
    Buffer.alloc(32, 9).toString("base64");

  await refreshHash(changed);

  await assert.rejects(
    decryptFHIRV2(
      changed,
      keys.privateKey,
      changed.documentHash,
      receiverKey
    )
  );
});

test("v2 wrong trusted ledger hash rejected", async () => {
  const { keys, encrypted, receiverKey } = await fixture();

  await assert.rejects(
    decryptFHIRV2(
      encrypted,
      keys.privateKey,
      "0".repeat(64),
      receiverKey
    ),
    /Envelope v2 integrity mismatch/
  );
});

test("v2 mismatched receiver fingerprint rejected at encryption", async () => {
  const { keys, receiverKey } = await fixture();

  await assert.rejects(
    encryptFHIRV2(
      fhir,
      keys.publicKey,
      {
        ...receiverKey,
        fingerprint: "b".repeat(64),
      }
    ),
    /Receiver public key fingerprint mismatch/
  );
});
