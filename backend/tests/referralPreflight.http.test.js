import test from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import Database from "better-sqlite3";
import express from "express";

import {
  validateNewReferralPreflight,
} from "../src/services/referralWritePreflight.js";

import {
  calculateReferralDocumentHash,
} from "../src/services/versionedReferralIntegrity.js";

test("M15 isolated HTTP fail-before-write contract", async t => {
  const db = new Database(":memory:");
  let server;

  try {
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

    db.prepare(`
      INSERT INTO institution_public_keys
      VALUES (?, 'org2', 1, ?, ?, 'active', NULL)
    `).run(
      "synthetic-key-v1",
      JSON.stringify(jwk),
      fingerprint
    );

    const v1Bytes = Buffer.from(
      "synthetic-legacy-referral"
    );

    const v1 = {
      version: 1,
      ciphertext: v1Bytes.toString("base64"),
      documentHash: createHash("sha256")
        .update(v1Bytes)
        .digest("hex"),
    };

    const v2 = {
      version: 2,
      algorithm: "AES-256-GCM + ECDH-P256 + HKDF-SHA256",
      receiverKey: {
        institutionId: "org2",
        keyId: "synthetic-key-v1",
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

    v2.documentHash = calculateReferralDocumentHash({
      ...v2,
      documentHash: "0".repeat(64),
    });

    let writeMode = "legacy";

    const writes = {
      registry: 0,
      minio: 0,
      fabric: 0,
    };

    function reset(mode) {
      writeMode = mode;
      writes.registry = 0;
      writes.minio = 0;
      writes.fabric = 0;
    }

    function assertNoWrites() {
      assert.deepEqual(writes, {
        registry: 0,
        minio: 0,
        fabric: 0,
      });
    }

    const app = express();
    app.use(express.json());

    // TEST-ONLY adapter, NOT the production referral route.
    app.post("/test/referrals", (req, res) => {
      let result;

      try {
        result = validateNewReferralPreflight({
          db,
          payload: req.body.payload,
          receiverInstitutionId: "org2",
          env: {
            NEXUSMED_REFERRAL_WRITE_MODE: writeMode,
          },
        });
      } catch (error) {
        return res.status(400).json({
          status: "preflight_rejected",
          error: error.message,
        });
      }

      // Simulated write boundary, reached only after validation.
      writes.registry += 1;
      writes.minio += 1;
      writes.fabric += 1;

      return res.status(201).json({
        status: "synthetic_accepted",
        version: result.version,
        documentHash: result.documentHash,
      });
    });

    server = await new Promise((resolve, reject) => {
      const listener = app.listen(0, "127.0.0.1");
      listener.once("listening", () => resolve(listener));
      listener.once("error", reject);
    });

    const url =
      `http://127.0.0.1:${server.address().port}/test/referrals`;

    async function post(payload) {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ payload }),
      });

      return {
        code: response.status,
        body: await response.json(),
      };
    }

    await t.test("legacy mode accepts v1", async () => {
      reset("legacy");

      const result = await post(v1);

      assert.equal(result.code, 201);
      assert.deepEqual(writes, {
        registry: 1,
        minio: 1,
        fabric: 1,
      });
    });

    await t.test("legacy mode blocks v2 before writes", async () => {
      reset("legacy");

      const result = await post(v2);

      assert.equal(result.code, 400);
      assertNoWrites();
    });

    await t.test("v2_only accepts valid v2", async () => {
      reset("v2_only");

      const result = await post(v2);

      assert.equal(result.code, 201);
      assert.equal(result.body.version, 2);
      assert.deepEqual(writes, {
        registry: 1,
        minio: 1,
        fabric: 1,
      });
    });

    await t.test("v2_only blocks v1 downgrade", async () => {
      reset("v2_only");

      const result = await post(v1);

      assert.equal(result.code, 400);
      assertNoWrites();
    });

    await t.test("tampered ciphertext blocked before writes", async () => {
      reset("v2_only");

      const payload = structuredClone(v2);
      payload.ciphertext =
        Buffer.alloc(32, 9).toString("base64");

      const result = await post(payload);

      assert.equal(result.code, 400);
      assertNoWrites();
    });

    await t.test("forged receiver key blocked before writes", async () => {
      reset("v2_only");

      const payload = structuredClone(v2);
      payload.receiverKey.keyId = "forged-key";

      payload.documentHash =
        calculateReferralDocumentHash(payload);

      const result = await post(payload);

      assert.equal(result.code, 400);
      assertNoWrites();
    });

    await t.test("retired key blocked before writes", async () => {
      reset("v2_only");

      db.prepare(`
        UPDATE institution_public_keys
        SET status = 'retired',
            retired_at = '2026-11-17 12:00:00'
      `).run();

      const result = await post(v2);

      assert.equal(result.code, 400);
      assertNoWrites();
    });

  } finally {
    if (server) {
      await new Promise((resolve, reject) => {
        server.close(error =>
          error ? reject(error) : resolve()
        );
      });
    }

    db.close();
  }
});
