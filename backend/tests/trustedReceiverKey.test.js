import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createHash,
  webcrypto,
} from "node:crypto";
import Database from "better-sqlite3";

import {
  verifyNewReferralReceiverKey,
} from "../src/services/trustedReceiverKey.js";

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
  const pair = await webcrypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const jwk = await webcrypto.subtle.exportKey(
    "jwk",
    pair.publicKey
  );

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

    INSERT INTO institutions VALUES
      ('org2', 'approved', 1);
  `);

  const keyId = "synthetic-key-v1";
  const digest = fingerprint(jwk);

  db.prepare(`
    INSERT INTO institution_public_keys
    VALUES (?, 'org2', 1, ?, ?, 'active', NULL)
  `).run(keyId, JSON.stringify(jwk), digest);

  const payload = {
    version: 2,
    algorithm: "AES-256-GCM + ECDH-P256 + HKDF-SHA256",
    receiverKey: {
      institutionId: "org2",
      keyId,
      version: 1,
      fingerprint: digest,
    },
    ciphertext: Buffer.alloc(32, 1).toString("base64"),
    iv: Buffer.alloc(12, 2).toString("base64"),
    wrappedKey: Buffer.alloc(48, 3).toString("base64"),
    wrapIv: Buffer.alloc(12, 4).toString("base64"),
    salt: Buffer.alloc(16, 5).toString("base64"),
    ephemeralPublicKey: jwk,
  };

  return { db, payload };
}

async function scenario(name, action) {
  await test(name, async () => {
    const { db, payload } = await fixture();

    try {
      await action(db, payload);
    } finally {
      db.close();
    }
  });
}

await scenario("valid registry key accepted", (db, payload) => {
  const result = verifyNewReferralReceiverKey(db, payload, "org2");
  assert.equal(result.keyId, "synthetic-key-v1");
});

await scenario("wrong key ID rejected", (db, payload) => {
  payload.receiverKey.keyId = "different-key";

  assert.throws(
    () => verifyNewReferralReceiverKey(db, payload, "org2"),
    /identity mismatch/
  );
});

await scenario("tampered registry fingerprint rejected", (db, payload) => {
  db.prepare(`
    UPDATE institution_public_keys SET fingerprint = ?
  `).run("b".repeat(64));

  // Keep the envelope claim synchronized with the modified row.
  payload.receiverKey.fingerprint = "b".repeat(64);

  assert.throws(
    () => verifyNewReferralReceiverKey(db, payload, "org2"),
    /fingerprint mismatch/
  );
});

await scenario("retired key rejected", (db, payload) => {
  db.prepare(`
    UPDATE institution_public_keys
    SET status = 'retired',
        retired_at = '2026-11-17 12:00:00'
  `).run();

  assert.throws(
    () => verifyNewReferralReceiverKey(db, payload, "org2"),
    /unavailable/
  );
});

await scenario("suspended institution rejected", (db, payload) => {
  db.prepare(`
    UPDATE institutions SET status = 'suspended'
  `).run();

  assert.throws(
    () => verifyNewReferralReceiverKey(db, payload, "org2"),
    /unavailable/
  );
});

await scenario("receiver permission revoked rejected", (db, payload) => {
  db.prepare(`
    UPDATE institutions SET can_receive = 0
  `).run();

  assert.throws(
    () => verifyNewReferralReceiverKey(db, payload, "org2"),
    /unavailable/
  );
});

await scenario("off-curve ephemeral point rejected", (db, payload) => {
  payload.ephemeralPublicKey = {
    kty: "EC",
    crv: "P-256",
    x: "A".repeat(43),
    y: "A".repeat(43),
  };

  assert.throws(
    () => verifyNewReferralReceiverKey(db, payload, "org2"),
    /Invalid P-256 ephemeral public key point/
  );
});

await scenario("off-curve registry point rejected", (db, payload) => {
  const invalid = {
    kty: "EC",
    crv: "P-256",
    x: "A".repeat(43),
    y: "A".repeat(43),
  };

  db.prepare(`
    UPDATE institution_public_keys
    SET public_key_jwk = ?, fingerprint = ?
  `).run(JSON.stringify(invalid), fingerprint(invalid));

  payload.receiverKey.fingerprint = fingerprint(invalid);

  assert.throws(
    () => verifyNewReferralReceiverKey(db, payload, "org2"),
    /Invalid registered P-256 point/
  );
});

await scenario("invalid registered JWK rejected", (db, payload) => {
  db.prepare(`
    UPDATE institution_public_keys
    SET public_key_jwk = ?
  `).run('{"kty":"EC","crv":"P-256","d":"private"}');

  assert.throws(
    () => verifyNewReferralReceiverKey(db, payload, "org2"),
    /Invalid registered P-256 public key/
  );
});
