import "fake-indexeddb/auto";

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

import {
  resolveSessionKeys,
} from "../src/services/sessionKeyResolver.js";

import {
  saveInstitutionKey,
} from "../src/services/institutionKeyStorage.js";

import {
  encryptFHIRV2,
  decryptFHIRV2,
} from "../src/services/cryptoServiceV2.js";

import {
  decryptVerifiedReferral,
} from "../src/services/decryptVerifiedReferral.js";

import {
  validateNewReferralPreflight,
} from "../../backend/src/services/referralWritePreflight.js";

import {
  calculateReferralDocumentHash,
} from "../../backend/src/services/versionedReferralIntegrity.js";

// Resolve SQLite from the existing backend dependency tree.
// No new package installation required.
const backendRequire = createRequire(
  new URL("../../backend/package.json", import.meta.url)
);
const Database = backendRequire("better-sqlite3");

const sender = {
  role: "org1",
  userId: "ic03c_sender",
  institutionId: "org1",
};

const receiver = {
  role: "org2",
  userId: "ic03c_receiver",
  institutionId: "org2",
};

const fhir = {
  resourceType: "Bundle",
  type: "collection",
  entry: [{
    resource: {
      resourceType: "Patient",
      id: "PAT_IC03C_SYNTH",
    },
  }, {
    resource: {
      resourceType: "ServiceRequest",
      id: "REF_IC03C_SYNTH",
    },
  }],
};

const v2Policy = {
  NEXUSMED_REFERRAL_WRITE_MODE: "v2_only",
};

function fingerprintOf(jwk) {
  return createHash("sha256")
    .update(Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x, "base64url"),
      Buffer.from(jwk.y, "base64url"),
    ]))
    .digest("hex");
}

function identity(key) {
  return {
    institutionId: key.institutionId,
    keyId: key.keyId,
    version: key.version,
    fingerprint: key.fingerprint,
  };
}

test("IC-03C isolated integrated E2EE V2 acceptance", async (t) => {
  const db = new Database(":memory:");
  const originalFetch = globalThis.fetch;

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

      INSERT INTO institutions VALUES
        ('org2', 'approved', 1);
    `);

    const keys = await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      false,
      ["deriveBits"]
    );

    const jwk = await crypto.subtle.exportKey(
      "jwk",
      keys.publicKey
    );

    const registered = {
      institutionId: "org2",
      keyId: "ic03c_org2_key",
      version: 1,
      fingerprint: fingerprintOf(jwk),
      publicKeyJwk: {
        kty: "EC",
        crv: "P-256",
        x: jwk.x,
        y: jwk.y,
      },
    };

    db.prepare(`
      INSERT INTO institution_public_keys
      VALUES (?, ?, ?, ?, ?, 'active', NULL)
    `).run(
      registered.keyId,
      registered.institutionId,
      registered.version,
      JSON.stringify(registered.publicKeyJwk),
      registered.fingerprint
    );

    globalThis.fetch = async (url, options) => {
      assert.equal(
        url,
        "/api/keys/institutions/org2/active"
      );
      assert.equal(options.credentials, "include");
      assert.equal(options.cache, "no-store");

      return {
        ok: true,
        status: 200,
        json: async () => structuredClone(registered),
      };
    };

    await saveInstitutionKey(
      receiver,
      registered.keyId,
      keys
    );

    let envelope;
    let trustedHash;

    await t.test("Org1 resolves registry public key only", async () => {
      const resolved = await resolveSessionKeys(sender, {
        receiverInstitutionId: "org2",
      });

      assert.equal(resolved.mode, "registry");
      assert.equal(resolved.privateKey, null);
      assert.equal(resolved.fingerprint, registered.fingerprint);
      assert.equal(resolved.keyId, registered.keyId);
      assert.equal(resolved.publicKey.extractable, false);

      envelope = await encryptFHIRV2(
        fhir,
        resolved.publicKeyJwk,
        identity(resolved)
      );

      assert.equal(envelope.version, 2);
      assert.equal(
        envelope.receiverKey.fingerprint,
        registered.fingerprint
      );
    });

    await t.test("Backend validates the same real ciphertext", () => {
      const result = validateNewReferralPreflight({
        db,
        payload: envelope,
        receiverInstitutionId: "org2",
        env: v2Policy,
      });

      assert.equal(result.version, 2);
      assert.equal(result.mode, "v2_only");
      assert.equal(result.documentHash, envelope.documentHash);

      trustedHash = result.documentHash;
    });

    await t.test("Org2 decrypts the same ciphertext", async () => {
      const resolved = await resolveSessionKeys(receiver);

      assert.equal(resolved.role, "org2");
      assert.equal(resolved.privateKey.extractable, false);

      const decrypted = await decryptFHIRV2(
        envelope,
        resolved.privateKey,
        trustedHash,
        identity(resolved)
      );

      assert.deepEqual(decrypted, fhir);
    });


    await t.test(
      "Org2 verified-read dispatch decrypts the same ciphertext",
      async () => {
        // Synthetic trust evidence only: NOT Fabric ledger evidence.
        const verifiedResponse = {
          status: "integrity_verified",
          verified: true,
          referralId: "IC03C_SYNTH_REF",
          ledgerHash: trustedHash,
          calculatedHash: calculateReferralDocumentHash(envelope),
          payload: envelope,
        };

        assert.equal(
          verifiedResponse.ledgerHash,
          verifiedResponse.calculatedHash
        );

        const decrypted = await decryptVerifiedReferral(
          receiver,
          verifiedResponse
        );

        assert.deepEqual(decrypted, fhir);
      }
    );

    await t.test("V1 downgrade fails at backend", () => {
      assert.throws(
        () => validateNewReferralPreflight({
          db,
          payload: { version: 1 },
          receiverInstitutionId: "org2",
          env: v2Policy,
        }),
        /LEGACY_REFERRAL_WRITE_DISABLED/
      );
    });

    await t.test("Forged receiver identity is rejected", () => {
      const forged = structuredClone(envelope);
      forged.receiverKey.keyId = "ic03c_forged_key";
      forged.documentHash =
        calculateReferralDocumentHash(forged);

      assert.throws(
        () => validateNewReferralPreflight({
          db,
          payload: forged,
          receiverInstitutionId: "org2",
          env: v2Policy,
        })
      );
    });

    await t.test("Tampering without hash update is rejected", () => {
      const tampered = structuredClone(envelope);
      const bytes = Buffer.from(
        tampered.ciphertext,
        "base64"
      );

      bytes[0] ^= 1;
      tampered.ciphertext = bytes.toString("base64");

      assert.throws(
        () => validateNewReferralPreflight({
          db,
          payload: tampered,
          receiverInstitutionId: "org2",
          env: v2Policy,
        }),
        /REFERRAL_DOCUMENT_HASH_MISMATCH/
      );
    });

    await t.test("AEAD rejects tampering even with recomputed hash", async () => {
      const tampered = structuredClone(envelope);
      const bytes = Buffer.from(
        tampered.ciphertext,
        "base64"
      );

      bytes[0] ^= 1;
      tampered.ciphertext = bytes.toString("base64");
      tampered.documentHash =
        calculateReferralDocumentHash(tampered);

      // Preflight validates hash and trusted registry binding.
      // Only recipient decryption authenticates the GCM tag.
      const result = validateNewReferralPreflight({
        db,
        payload: tampered,
        receiverInstitutionId: "org2",
        env: v2Policy,
      });

      const resolved = await resolveSessionKeys(receiver);

      await assert.rejects(
        decryptFHIRV2(
          tampered,
          resolved.privateKey,
          result.documentHash,
          identity(resolved)
        )
      );
    });

    await t.test("Wrong Org2 private key cannot decrypt", async () => {
      const wrong = await crypto.subtle.generateKey(
        { name: "ECDH", namedCurve: "P-256" },
        false,
        ["deriveBits"]
      );

      await assert.rejects(
        decryptFHIRV2(
          envelope,
          wrong.privateKey,
          trustedHash,
          identity(registered)
        )
      );
    });

    await t.test("Retired registry key fails backend preflight", () => {
      db.prepare(`
        UPDATE institution_public_keys
        SET status = 'retired',
            retired_at = '2026-11-30 00:00:00'
        WHERE key_id = ?
      `).run(registered.keyId);

      assert.throws(
        () => validateNewReferralPreflight({
          db,
          payload: envelope,
          receiverInstitutionId: "org2",
          env: v2Policy,
        })
      );
    });

    console.log("IC03C_REAL_V2_CIPHERTEXT=PASS");
    console.log("IC03C_TRUSTED_SQLITE_PREFLIGHT=PASS");
    console.log("IC03C_ORG2_NONEXTRACTABLE_DECRYPT=PASS");
    console.log("IC03C_NEGATIVE_SECURITY=PASS");
    console.log("IC03C_LIVE_FABRIC_SUBMISSION=NO");
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});
