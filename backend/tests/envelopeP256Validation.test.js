import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createPublicKey,
  webcrypto,
} from "node:crypto";

import {
  canonicalEnvelopeV2 as frontendCanonical,
  validateEnvelopeV2Point as validateFrontend,
} from "../../frontend/src/services/envelopeIntegrity.js";

import {
  canonicalEnvelopeV2 as backendCanonical,
  validateEnvelopeV2Point as validateBackend,
} from "../src/services/envelopeIntegrity.js";

function fixture(jwk) {
  return {
    version: 2,
    algorithm: "AES-256-GCM + ECDH-P256 + HKDF-SHA256",
    receiverKey: {
      institutionId: "org2",
      keyId: "synthetic-key",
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
}

async function browserAccepts(jwk) {
  try {
    await webcrypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      []
    );
    return true;
  } catch {
    return false;
  }
}

function backendAccepts(jwk) {
  try {
    createPublicKey({
      key: {
        kty: jwk.kty,
        crv: jwk.crv,
        x: jwk.x,
        y: jwk.y,
      },
      format: "jwk",
    });
    return true;
  } catch {
    return false;
  }
}

test("valid generated P-256 point accepted by both", async () => {
  const pair = await webcrypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const jwk = await webcrypto.subtle.exportKey(
    "jwk",
    pair.publicKey
  );

  assert.equal(await browserAccepts(jwk), true);
  assert.equal(backendAccepts(jwk), true);

  assert.equal(
    frontendCanonical(fixture(jwk)),
    backendCanonical(fixture(jwk))
  );
});

test("syntactically valid off-curve point is rejected", async () => {
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: "A".repeat(43),
    y: "A".repeat(43),
    ext: true,
    key_ops: [],
  };

  // This isolates the current format-validation gap.
  assert.equal(
    frontendCanonical(fixture(jwk)),
    backendCanonical(fixture(jwk))
  );

  assert.equal(
    await browserAccepts(jwk),
    false,
    "WebCrypto must reject invalid P-256 point"
  );

  assert.equal(
    backendAccepts(jwk),
    false,
    "Node crypto must reject invalid P-256 point"
  );
});

test("private coordinate is rejected by canonicalization", () => {
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: "A".repeat(43),
    y: "A".repeat(43),
    d: "A".repeat(43),
  };

  assert.throws(
    () => frontendCanonical(fixture(jwk)),
    /Unexpected ephemeral JWK fields/
  );

  assert.throws(
    () => backendCanonical(fixture(jwk)),
    /Unexpected ephemeral JWK fields/
  );
});


test("real P-256 point passes integrated validators", async () => {
  const pair = await webcrypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const jwk = await webcrypto.subtle.exportKey(
    "jwk",
    pair.publicKey
  );

  assert.equal(
    await validateFrontend(fixture(jwk)),
    true
  );

  assert.equal(
    validateBackend(fixture(jwk)),
    true
  );
});

test("off-curve point fails integrated validators", async () => {
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: "A".repeat(43),
    y: "A".repeat(43),
    ext: true,
    key_ops: [],
  };

  await assert.rejects(
    () => validateFrontend(fixture(jwk)),
    /Invalid P-256 ephemeral public key point/
  );

  assert.throws(
    () => validateBackend(fixture(jwk)),
    /Invalid P-256 ephemeral public key point/
  );
});

test("private JWK coordinate fails integrated validators", async () => {
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: "A".repeat(43),
    y: "A".repeat(43),
    d: "A".repeat(43),
  };

  await assert.rejects(
    () => validateFrontend(fixture(jwk)),
    /Unexpected ephemeral JWK fields/
  );

  assert.throws(
    () => validateBackend(fixture(jwk)),
    /Unexpected ephemeral JWK fields/
  );
});
