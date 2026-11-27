import assert from "node:assert/strict";
import { test } from "node:test";

import {
  validateReceiverKeyBinding,
} from "../src/services/envelopeReceiverBinding.js";

function fixture() {
  const receiverKey = {
    institutionId: "org2",
    keyId: "synthetic-key-v1",
    version: 1,
    fingerprint: "a".repeat(64),
  };

  const payload = {
    version: 2,
    algorithm: "AES-256-GCM + ECDH-P256 + HKDF-SHA256",
    receiverKey,
    ciphertext: Buffer.alloc(32, 1).toString("base64"),
    iv: Buffer.alloc(12, 2).toString("base64"),
    wrappedKey: Buffer.alloc(48, 3).toString("base64"),
    wrapIv: Buffer.alloc(12, 4).toString("base64"),
    salt: Buffer.alloc(16, 5).toString("base64"),
    ephemeralPublicKey: {
      kty: "EC",
      crv: "P-256",
      x: "A".repeat(43),
      y: "B".repeat(43),
    },
  };

  const registry = {
    institution_id: "org2",
    key_id: "synthetic-key-v1",
    version: 1,
    fingerprint: "a".repeat(64),
    status: "active",
    retired_at: null,
  };

  return { payload, registry };
}

test("matching active receiver key accepted", () => {
  const { payload, registry } = fixture();

  const result = validateReceiverKeyBinding(
    payload, registry, "org2"
  );

  assert.equal(result.keyId, registry.key_id);
  assert.equal(result.version, 1);
});

test("missing registry record rejected", () => {
  const { payload } = fixture();

  assert.throws(
    () => validateReceiverKeyBinding(payload, null, "org2"),
    /unavailable/
  );
});

test("different receiver institution rejected", () => {
  const { payload, registry } = fixture();

  assert.throws(
    () => validateReceiverKeyBinding(payload, registry, "org3"),
    /institution mismatch/
  );
});

test("incorrect key ID rejected", () => {
  const { payload, registry } = fixture();

  payload.receiverKey.keyId = "synthetic-other-key";

  assert.throws(
    () => validateReceiverKeyBinding(payload, registry, "org2"),
    /identity mismatch/
  );
});

test("incorrect key version rejected", () => {
  const { payload, registry } = fixture();

  payload.receiverKey.version = 2;

  assert.throws(
    () => validateReceiverKeyBinding(payload, registry, "org2"),
    /identity mismatch/
  );
});

test("incorrect fingerprint rejected", () => {
  const { payload, registry } = fixture();

  payload.receiverKey.fingerprint = "b".repeat(64);

  assert.throws(
    () => validateReceiverKeyBinding(payload, registry, "org2"),
    /identity mismatch/
  );
});

test("retired registry key rejected for new referral", () => {
  const { payload, registry } = fixture();

  registry.status = "retired";
  registry.retired_at = "2026-11-17 12:00:00";

  assert.throws(
    () => validateReceiverKeyBinding(payload, registry, "org2"),
    /not active/
  );
});

test("invalid envelope rejected before binding", () => {
  const { payload, registry } = fixture();

  payload.version = 1;

  assert.throws(
    () => validateReceiverKeyBinding(payload, registry, "org2"),
    /Unsupported envelope contract/
  );
});
