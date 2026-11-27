import assert from "node:assert/strict";
import { test } from "node:test";
import {
  calculateEnvelopeV2Hash,
  canonicalEnvelopeV2,
} from "../src/services/envelopeIntegrity.js";

function fixture() {
  return {
    version: 2,
    algorithm: "AES-256-GCM + ECDH-P256 + HKDF-SHA256",
    receiverKey: {
      institutionId: "org2",
      keyId: "synthetic-key-001",
      version: 1,
      fingerprint: "a".repeat(64),
    },
    ciphertext: Buffer.alloc(32, 1).toString("base64"),
    iv: "AAAAAAAAAAAAAAAA",
    wrappedKey: Buffer.alloc(48, 2).toString("base64"),
    wrapIv: "BBBBBBBBBBBBBBBB",
    salt: "AAAAAAAAAAAAAAAAAAAAAA==",
    ephemeralPublicKey: {
      kty: "EC",
      crv: "P-256",
      x: "A".repeat(43),
      y: "B".repeat(43),
    },
  };
}

test("v2 hash is deterministic", async () => {
  const input = fixture();
  const first = await calculateEnvelopeV2Hash(input);
  const second = await calculateEnvelopeV2Hash(input);

  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(first, second);
});

test("property insertion order does not change hash", async () => {
  const input = fixture();
  const reordered = Object.fromEntries(
    Object.entries(input).reverse()
  );

  reordered.receiverKey = Object.fromEntries(
    Object.entries(input.receiverKey).reverse()
  );

  reordered.ephemeralPublicKey = Object.fromEntries(
    Object.entries(input.ephemeralPublicKey).reverse()
  );

  assert.equal(
    await calculateEnvelopeV2Hash(input),
    await calculateEnvelopeV2Hash(reordered)
  );
});

test("ciphertext mutation changes v2 hash", async () => {
  const input = fixture();
  const changed = {
    ...input,
    ciphertext: Buffer.alloc(32, 8).toString("base64"),
  };

  assert.notEqual(
    await calculateEnvelopeV2Hash(input),
    await calculateEnvelopeV2Hash(changed)
  );
});

test("receiver identity mutation changes v2 hash", async () => {
  const input = fixture();
  const changed = {
    ...input,
    receiverKey: {
      ...input.receiverKey,
      keyId: "synthetic-key-002",
    },
  };

  assert.notEqual(
    await calculateEnvelopeV2Hash(input),
    await calculateEnvelopeV2Hash(changed)
  );
});

test("wrapping metadata mutation changes v2 hash", async () => {
  const input = fixture();
  const changed = {
    ...input,
    wrappedKey: Buffer.alloc(48, 9).toString("base64"),
  };

  assert.notEqual(
    await calculateEnvelopeV2Hash(input),
    await calculateEnvelopeV2Hash(changed)
  );
});

test("reject unsupported envelope version", () => {
  assert.throws(
    () => canonicalEnvelopeV2({
      ...fixture(),
      version: 1,
    }),
    /Unsupported envelope contract/
  );
});

test("reject extra unauthenticated fields", () => {
  assert.throws(
    () => canonicalEnvelopeV2({
      ...fixture(),
      unexpected: "not-protected",
    }),
    /Unexpected or missing envelope fields/
  );
});

test("reject noncanonical Base64", () => {
  assert.throws(
    () => canonicalEnvelopeV2({
      ...fixture(),
      ciphertext: "Y2lwaGVydGV4dA",
    }),
    /Invalid canonical Base64/
  );
});

test("real WebCrypto JWK accepted and normalized", async () => {
  const { webcrypto, createHash } = await import("node:crypto");

  const keys = await webcrypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const jwk = await webcrypto.subtle.exportKey(
    "jwk",
    keys.publicKey
  );

  const input = {
    ...fixture(),
    ephemeralPublicKey: jwk,
  };

  const canonical = canonicalEnvelopeV2(input);

  const nodeHash = createHash("sha256")
    .update(canonical, "utf8")
    .digest("hex");

  const webHash = await calculateEnvelopeV2Hash(input);

  assert.equal(nodeHash, webHash);
  assert.match(webHash, /^[a-f0-9]{64}$/);
});

test("JWK metadata does not change canonical hash", async () => {
  const original = fixture();

  const withMetadata = {
    ...original,
    ephemeralPublicKey: {
      ...original.ephemeralPublicKey,
      ext: true,
      key_ops: [],
    },
  };

  assert.equal(
    await calculateEnvelopeV2Hash(original),
    await calculateEnvelopeV2Hash(withMetadata)
  );
});

test("private JWK coordinate rejected", () => {
  const input = fixture();

  assert.throws(
    () => canonicalEnvelopeV2({
      ...input,
      ephemeralPublicKey: {
        ...input.ephemeralPublicKey,
        d: "A".repeat(43),
      },
    }),
    /Unexpected ephemeral JWK fields/
  );
});

test("unsafe JWK operations rejected", () => {
  const input = fixture();

  assert.throws(
    () => canonicalEnvelopeV2({
      ...input,
      ephemeralPublicKey: {
        ...input.ephemeralPublicKey,
        key_ops: ["deriveBits"],
      },
    }),
    /Invalid ephemeral public key/
  );
});


test("reject incorrect AES-GCM IV length", () => {
  const invalid = {
    ...fixture(),
    iv: Buffer.alloc(8).toString("base64"),
  };

  assert.throws(
    () => canonicalEnvelopeV2(invalid),
    /Invalid iv length/
  );
});

test("reject incorrect wrapping IV length", () => {
  const invalid = {
    ...fixture(),
    wrapIv: Buffer.alloc(8).toString("base64"),
  };

  assert.throws(
    () => canonicalEnvelopeV2(invalid),
    /Invalid wrapIv length/
  );
});

test("reject incorrect HKDF salt length", () => {
  const invalid = {
    ...fixture(),
    salt: Buffer.alloc(8).toString("base64"),
  };

  assert.throws(
    () => canonicalEnvelopeV2(invalid),
    /Invalid salt length/
  );
});

test("reject incorrect wrapped AES key length", () => {
  const invalid = {
    ...fixture(),
    wrappedKey: Buffer.alloc(32).toString("base64"),
  };

  assert.throws(
    () => canonicalEnvelopeV2(invalid),
    /Invalid wrappedKey length/
  );
});

test("reject oversized ciphertext", () => {
  const invalid = {
    ...fixture(),
    ciphertext: Buffer.alloc(
      2 * 1024 * 1024 + 1
    ).toString("base64"),
  };

  assert.throws(
    () => canonicalEnvelopeV2(invalid),
    /exceeds size limit/
  );
});

test("reject truncated ciphertext", () => {
  const invalid = {
    ...fixture(),
    ciphertext: Buffer.alloc(16).toString("base64"),
  };

  assert.throws(
    () => canonicalEnvelopeV2(invalid),
    /Invalid ciphertext length/
  );
});
