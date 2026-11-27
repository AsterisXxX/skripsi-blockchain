import assert from "node:assert/strict";
import { test } from "node:test";
import { webcrypto } from "node:crypto";

import {
  canonicalEnvelopeV2 as frontendCanonical,
  calculateEnvelopeV2Hash as frontendHash,
} from "../../frontend/src/services/envelopeIntegrity.js";

import {
  canonicalEnvelopeV2 as backendCanonical,
  calculateEnvelopeV2Hash as backendHash,
} from "../src/services/envelopeIntegrity.js";

async function fixture() {
  const pair = await webcrypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const jwk = await webcrypto.subtle.exportKey(
    "jwk",
    pair.publicKey
  );

  return {
    version: 2,
    algorithm: "AES-256-GCM + ECDH-P256 + HKDF-SHA256",
    receiverKey: {
      institutionId: "org2",
      keyId: "synthetic-registry-key",
      version: 1,
      fingerprint: "a".repeat(64),
    },
    ciphertext: Buffer.from(
      "synthetic-encrypted-document"
    ).toString("base64"),
    iv: Buffer.alloc(12, 1).toString("base64"),
    wrappedKey: Buffer.alloc(48, 2).toString("base64"),
    wrapIv: Buffer.alloc(12, 3).toString("base64"),
    salt: Buffer.alloc(16, 4).toString("base64"),
    ephemeralPublicKey: jwk,
  };
}

async function compare(payload) {
  const frontend = await frontendHash(payload);
  const backend = backendHash(payload);

  assert.match(frontend, /^[a-f0-9]{64}$/);
  assert.equal(frontend, backend);
  assert.equal(
    frontendCanonical(payload),
    backendCanonical(payload)
  );

  return frontend;
}

test("real WebCrypto JWK produces identical hashes", async () => {
  await compare(await fixture());
});

test("property order does not affect either runtime", async () => {
  const original = await fixture();
  const reordered = Object.fromEntries(
    Object.entries(original).reverse()
  );

  reordered.receiverKey = Object.fromEntries(
    Object.entries(original.receiverKey).reverse()
  );

  const first = await compare(original);
  const second = await compare(reordered);

  assert.equal(first, second);
});

test("ciphertext mutation changes both hashes", async () => {
  const original = await fixture();
  const changed = {
    ...original,
    ciphertext: Buffer.alloc(32, 9).toString("base64"),
  };

  assert.notEqual(
    await compare(original),
    await compare(changed)
  );
});

test("receiver key identity mutation changes hashes", async () => {
  const original = await fixture();
  const changed = {
    ...original,
    receiverKey: {
      ...original.receiverKey,
      keyId: "different-key",
    },
  };

  assert.notEqual(
    await compare(original),
    await compare(changed)
  );
});

test("wrapping metadata mutation changes hashes", async () => {
  const original = await fixture();
  const changed = {
    ...original,
    wrapIv: Buffer.alloc(12, 9).toString("base64"),
  };

  assert.notEqual(
    await compare(original),
    await compare(changed)
  );
});

test("both reject unexpected payload fields", async () => {
  const invalid = {
    ...await fixture(),
    extraField: "unverified",
  };

  assert.throws(
    () => backendHash(invalid),
    /Unexpected or missing envelope fields/
  );

  await assert.rejects(
    () => frontendHash(invalid),
    /Unexpected or missing envelope fields/
  );
});

test("both reject private JWK coordinates", async () => {
  const original = await fixture();
  const invalid = {
    ...original,
    ephemeralPublicKey: {
      ...original.ephemeralPublicKey,
      d: "A".repeat(43),
    },
  };

  assert.throws(
    () => backendHash(invalid),
    /Unexpected ephemeral JWK fields/
  );

  await assert.rejects(
    () => frontendHash(invalid),
    /Unexpected ephemeral JWK fields/
  );
});
