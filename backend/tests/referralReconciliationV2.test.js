import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { Readable } from "node:stream";
import Database from "better-sqlite3";

import {
  inspectReferralReconciliation,
} from "../src/services/referralReconciliationService.js";

import {
  calculateReferralDocumentHash,
} from "../src/services/versionedReferralIntegrity.js";

const REFERRAL_ID = "REF-M15-RECON-V2";

async function fixture() {
  const db = new Database(":memory:");

  db.exec(`
    CREATE TABLE referral_registry (
      referral_id TEXT PRIMARY KEY,
      document_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      receiver_institution_id TEXT NOT NULL,
      target_department_id TEXT NOT NULL,
      fabric_transaction_id TEXT
    );
  `);

  const pair = await webcrypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );

  const publicKey = await webcrypto.subtle.exportKey(
    "jwk",
    pair.publicKey
  );

  const payload = {
    version: 2,
    algorithm: "AES-256-GCM + ECDH-P256 + HKDF-SHA256",
    receiverKey: {
      institutionId: "org2",
      keyId: "synthetic-recon-key-v1",
      version: 1,
      fingerprint: "a".repeat(64),
    },
    ciphertext: Buffer.alloc(32, 1).toString("base64"),
    iv: Buffer.alloc(12, 2).toString("base64"),
    wrappedKey: Buffer.alloc(48, 3).toString("base64"),
    wrapIv: Buffer.alloc(12, 4).toString("base64"),
    salt: Buffer.alloc(16, 5).toString("base64"),
    ephemeralPublicKey: publicKey,
  };

  payload.documentHash = calculateReferralDocumentHash({
    ...payload,
    documentHash: "0".repeat(64),
  });

  const originalHash = payload.documentHash;

  db.prepare(`
    INSERT INTO referral_registry (
      referral_id,
      document_hash,
      status,
      receiver_institution_id,
      target_department_id,
      fabric_transaction_id
    ) VALUES (?, ?, 'committed', 'org2',
              'poli_umum_org2', 'synthetic-tx-v2')
  `).run(REFERRAL_ID, originalHash);

  const document = {
    referralId: REFERRAL_ID,
    payload,
  };

  let ledgerHash = originalHash;

  const minioClient = {
    async getObject() {
      return Readable.from([
        Buffer.from(JSON.stringify(document)),
      ]);
    },
  };

  async function getReferralFromFabric() {
    return {
      referralId: REFERRAL_ID,
      recordHash: ledgerHash,
    };
  }

  async function inspect() {
    return inspectReferralReconciliation({
      db,
      minioClient,
      bucket: "synthetic-v2-bucket",
      getReferralFromFabric,
      referralId: REFERRAL_ID,
    });
  }

  return {
    db,
    document,
    inspect,
    setLedgerHash(value) {
      ledgerHash = value;
    },
  };
}

async function scenario(name, action) {
  await test(name, async () => {
    const context = await fixture();

    try {
      await action(context);
    } finally {
      context.db.close();
    }
  });
}

await scenario(
  "v2 consistent envelope and ledger accepted",
  async ({ inspect }) => {
    const result = await inspect();

    assert.equal(result.status, "ledger_consistent");
    assert.equal(result.storageVerified, true);
    assert.equal(result.ledgerVerified, true);
  }
);

await scenario(
  "v2 remains verifiable without active key lookup",
  async ({ inspect }) => {
    // Historical reconciliation intentionally does not
    // require a currently active receiver key.
    const result = await inspect();

    assert.equal(result.status, "ledger_consistent");
  }
);

await scenario(
  "v2 wrapping metadata tampering rejected",
  async ({ document, inspect }) => {
    document.payload.wrapIv =
      Buffer.alloc(12, 9).toString("base64");

    const result = await inspect();

    assert.equal(result.status, "storage_hash_mismatch");
  }
);

await scenario(
  "v2 receiver identity tampering rejected",
  async ({ document, inspect }) => {
    document.payload.receiverKey.keyId = "forged-key";

    const result = await inspect();

    assert.equal(result.status, "storage_hash_mismatch");
  }
);

await scenario(
  "v2 forged recomputed envelope hash rejected",
  async ({ document, inspect }) => {
    document.payload.receiverKey.keyId = "forged-key";

    document.payload.documentHash =
      calculateReferralDocumentHash(document.payload);

    const result = await inspect();

    assert.equal(result.status, "storage_hash_mismatch");
  }
);

await scenario(
  "v2 Fabric ledger hash mismatch detected",
  async ({ inspect, setLedgerHash }) => {
    setLedgerHash("f".repeat(64));

    const result = await inspect();

    assert.equal(result.status, "ledger_mismatch");
    assert.equal(result.storageVerified, true);
  }
);

await scenario(
  "v2 invalid P-256 ephemeral point rejected",
  async ({ document, inspect }) => {
    document.payload.ephemeralPublicKey = {
      kty: "EC",
      crv: "P-256",
      x: "A".repeat(43),
      y: "A".repeat(43),
    };

    // Attacker recomputes the self-declared envelope hash,
    // but cannot update the trusted SQLite/Fabric hash.
    document.payload.documentHash =
      calculateReferralDocumentHash(document.payload);

    const result = await inspect();

    assert.notEqual(result.status, "ledger_consistent");
    assert.equal(result.status, "storage_hash_mismatch");
  }
);

await scenario(
  "unsupported version fails closed",
  async ({ document, inspect }) => {
    document.payload.version = 99;

    const result = await inspect();

    assert.equal(result.status, "storage_invalid");
  }
);
