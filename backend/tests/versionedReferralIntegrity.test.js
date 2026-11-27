import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, webcrypto } from "node:crypto";

import {
  calculateReferralDocumentHash,
  verifyReferralDocumentHash,
} from "../src/services/versionedReferralIntegrity.js";

function v1Fixture() {
  const ciphertext = Buffer.from(
    "synthetic-historical-ciphertext"
  );

  return {
    version: 1,
    algorithm: "AES-256-GCM + ECDH-P256 + HKDF-SHA256",
    ciphertext: ciphertext.toString("base64"),
    iv: "synthetic-legacy-iv",
    wrappedKey: "synthetic-legacy-wrapped-key",
    wrapIv: "synthetic-legacy-wrap-iv",
    salt: "synthetic-legacy-salt",
    ephemeralPublicKey: {},
    documentHash: createHash("sha256")
      .update(ciphertext)
      .digest("hex"),
  };
}

async function v2Fixture() {
  const pair = await webcrypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const jwk = await webcrypto.subtle.exportKey(
    "jwk",
    pair.publicKey
  );

  const payload = {
    version: 2,
    algorithm: "AES-256-GCM + ECDH-P256 + HKDF-SHA256",
    receiverKey: {
      institutionId: "org2",
      keyId: "synthetic-key-v1",
      version: 1,
      fingerprint: "a".repeat(64),
    },
    ciphertext: Buffer.alloc(32, 1).toString("base64"),
    iv: Buffer.alloc(12, 2).toString("base64"),
    wrappedKey: Buffer.alloc(48, 3).toString("base64"),
    wrapIv: Buffer.alloc(12, 4).toString("base64"),
    salt: Buffer.alloc(16, 5).toString("base64"),
    ephemeralPublicKey: jwk,
  };

  return {
    ...payload,
    documentHash: calculateReferralDocumentHash({
      ...payload,
      documentHash: "0".repeat(64),
    }),
  };
}

test("v1 preserves historical ciphertext hashing", () => {
  const payload = v1Fixture();

  const result = verifyReferralDocumentHash(
    payload,
    payload.documentHash
  );

  assert.equal(result.version, 1);
  assert.equal(result.verified, true);
});

test("v2 validates complete canonical envelope hash", async () => {
  const payload = await v2Fixture();

  const result = verifyReferralDocumentHash(
    payload,
    payload.documentHash
  );

  assert.equal(result.version, 2);
  assert.equal(result.verified, true);
});

test("v2 detects receiver key metadata tampering", async () => {
  const payload = await v2Fixture();

  payload.receiverKey = {
    ...payload.receiverKey,
    keyId: "tampered-key",
  };

  assert.throws(
    () => verifyReferralDocumentHash(
      payload,
      payload.documentHash
    ),
    /hash mismatch/
  );
});

test("v2 detects wrapping metadata tampering", async () => {
  const payload = await v2Fixture();

  payload.wrapIv = Buffer.alloc(12, 9).toString("base64");

  assert.throws(
    () => verifyReferralDocumentHash(
      payload,
      payload.documentHash
    ),
    /hash mismatch/
  );
});

test("v2 rejects additional fields", async () => {
  const payload = await v2Fixture();

  payload.unexpected = "unprotected";

  assert.throws(
    () => calculateReferralDocumentHash(payload),
    /Invalid v2 envelope fields/
  );
});

test("v2 rejects an invalid ephemeral point", async () => {
  const payload = await v2Fixture();

  payload.ephemeralPublicKey = {
    kty: "EC",
    crv: "P-256",
    x: "A".repeat(43),
    y: "A".repeat(43),
  };

  payload.documentHash =
    calculateReferralDocumentHash(payload);

  assert.throws(
    () => verifyReferralDocumentHash(
      payload,
      payload.documentHash
    ),
    /Invalid P-256 ephemeral public key point/
  );
});

test("v1 rejects tampered ciphertext", () => {
  const payload = v1Fixture();

  payload.ciphertext = Buffer.from(
    "tampered-ciphertext"
  ).toString("base64");

  assert.throws(
    () => verifyReferralDocumentHash(
      payload,
      payload.documentHash
    ),
    /hash mismatch/
  );
});

test("unsupported envelope version rejected", () => {
  const payload = {
    ...v1Fixture(),
    version: 3,
  };

  assert.throws(
    () => calculateReferralDocumentHash(payload),
    /Unsupported referral envelope version/
  );
});

test("v2 rejects a mismatched trusted ledger hash", async () => {
  const payload = await v2Fixture();

  assert.throws(
    () => verifyReferralDocumentHash(
      payload,
      "f".repeat(64)
    ),
    /hash mismatch/
  );
});
