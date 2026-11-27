import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createHash,
  webcrypto,
} from "node:crypto";
import Database from "better-sqlite3";

import {
  validateNewReferralPreflight,
} from "../src/services/referralWritePreflight.js";

import {
  calculateReferralDocumentHash,
} from "../src/services/versionedReferralIntegrity.js";

const LEGACY = {};
const V2_ONLY = {
  NEXUSMED_REFERRAL_WRITE_MODE: "v2_only",
};

function v1Fixture() {
  const bytes = Buffer.from(
    "synthetic-historical-ciphertext"
  );

  return {
    version: 1,
    algorithm: "AES-256-GCM + ECDH-P256 + HKDF-SHA256",
    ciphertext: bytes.toString("base64"),
    iv: "synthetic-iv",
    wrappedKey: "synthetic-wrapped",
    wrapIv: "synthetic-wrap-iv",
    salt: "synthetic-salt",
    ephemeralPublicKey: {},
    documentHash: createHash("sha256")
      .update(bytes)
      .digest("hex"),
  };
}

async function v2Fixture() {
  const db = new Database(":memory:");

  db.exec(`
    CREATE TABLE institutions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      can_receive INTEGER NOT NULL
    );

    CREATE TABLE institution_public_keys (
      key_id TEXT PRIMARY KEY,
      institution_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      public_key_jwk TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      status TEXT NOT NULL,
      retired_at TEXT
    );

    INSERT INTO institutions
    VALUES ('org2', 'approved', 1);
  `);

  const pair = await webcrypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const jwk = await webcrypto.subtle.exportKey(
    "jwk",
    pair.publicKey
  );

  const fingerprint = createHash("sha256")
    .update(Buffer.concat([
      Buffer.from([0x04]),
      Buffer.from(jwk.x, "base64url"),
      Buffer.from(jwk.y, "base64url"),
    ]))
    .digest("hex");

  const keyId = "synthetic-key-v1";

  db.prepare(`
    INSERT INTO institution_public_keys
    VALUES (?, 'org2', 1, ?, ?, 'active', NULL)
  `).run(keyId, JSON.stringify(jwk), fingerprint);

  const payload = {
    version: 2,
    algorithm: "AES-256-GCM + ECDH-P256 + HKDF-SHA256",
    receiverKey: {
      institutionId: "org2",
      keyId,
      version: 1,
      fingerprint,
    },
    ciphertext: Buffer.alloc(32, 1).toString("base64"),
    iv: Buffer.alloc(12, 2).toString("base64"),
    wrappedKey: Buffer.alloc(48, 3).toString("base64"),
    wrapIv: Buffer.alloc(12, 4).toString("base64"),
    salt: Buffer.alloc(16, 5).toString("base64"),
    ephemeralPublicKey: jwk,
  };

  payload.documentHash =
    calculateReferralDocumentHash({
      ...payload,
      documentHash: "0".repeat(64),
    });

  return { db, payload };
}

function run(db, payload, env) {
  return validateNewReferralPreflight({
    db,
    payload,
    receiverInstitutionId: "org2",
    env,
  });
}

test("default legacy mode accepts v1", () => {
  const result = run(null, v1Fixture(), LEGACY);

  assert.equal(result.version, 1);
  assert.equal(result.receiverKey, null);
});

test("default legacy mode rejects v2", async () => {
  const { db, payload } = await v2Fixture();

  try {
    assert.throws(
      () => run(db, payload, LEGACY),
      /REFERRAL_V2_NOT_ENABLED/
    );
  } finally {
    db.close();
  }
});

test("v2_only accepts valid registry-bound v2", async () => {
  const { db, payload } = await v2Fixture();

  try {
    const result = run(db, payload, V2_ONLY);

    assert.equal(result.version, 2);
    assert.equal(result.receiverKey.keyId,
      "synthetic-key-v1");
    assert.equal(result.documentHash,
      payload.documentHash);
  } finally {
    db.close();
  }
});

test("v2_only rejects legacy downgrade", () => {
  assert.throws(
    () => run(null, v1Fixture(), V2_ONLY),
    /LEGACY_REFERRAL_WRITE_DISABLED/
  );
});

test("v2_only rejects tampered ciphertext", async () => {
  const { db, payload } = await v2Fixture();

  try {
    payload.ciphertext =
      Buffer.alloc(32, 9).toString("base64");

    assert.throws(
      () => run(db, payload, V2_ONLY),
      /REFERRAL_DOCUMENT_HASH_MISMATCH/
    );
  } finally {
    db.close();
  }
});

test("v2_only rejects altered receiver identity", async () => {
  const { db, payload } = await v2Fixture();

  try {
    payload.receiverKey.keyId = "different-key";

    // Recompute hash to simulate a forged envelope.
    payload.documentHash =
      calculateReferralDocumentHash(payload);

    assert.throws(
      () => run(db, payload, V2_ONLY),
      /Receiver key identity mismatch/
    );
  } finally {
    db.close();
  }
});

test("v2_only rejects retired registry key", async () => {
  const { db, payload } = await v2Fixture();

  try {
    db.prepare(`
      UPDATE institution_public_keys
      SET status = 'retired',
          retired_at = '2026-11-17 12:00:00'
    `).run();

    assert.throws(
      () => run(db, payload, V2_ONLY),
      /unavailable/
    );
  } finally {
    db.close();
  }
});

test("v2_only rejects missing trusted database", async () => {
  const { db, payload } = await v2Fixture();

  try {
    assert.throws(
      () => run(null, payload, V2_ONLY),
      /TRUSTED_REGISTRY_DATABASE_UNAVAILABLE/
    );
  } finally {
    db.close();
  }
});

test("invalid write mode fails closed", () => {
  assert.throws(
    () => run(null, v1Fixture(), {
      NEXUSMED_REFERRAL_WRITE_MODE: "mixed",
    }),
    /INVALID_REFERRAL_WRITE_MODE/
  );
});

test("invalid document hash rejected", () => {
  const payload = v1Fixture();
  payload.documentHash = "not-a-hash";

  assert.throws(
    () => run(null, payload, LEGACY),
    /INVALID_REFERRAL_DOCUMENT_HASH/
  );
});
