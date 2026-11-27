/**
 * M15 offline ownership prototype.
 *
 * No production wiring, Fabric calls or automatic migration.
 * Both ownership and journal remain immutable.
 */

import {
  prepareFabricSubmissionV3,
} from "./fabricSubmissionJournalV3.js";

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HASH = /^[a-f0-9]{64}$/;

export function migrateOwnershipPrototypeV3(db) {
  return db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS
        fabric_submission_ownership_proto_v3 (
          referral_id TEXT PRIMARY KEY
            REFERENCES referral_registry(referral_id),

          document_hash TEXT NOT NULL,

          owner TEXT NOT NULL
            CHECK (owner IN ('legacy', 'journal')),

          claimed_at TEXT NOT NULL
            DEFAULT CURRENT_TIMESTAMP
        );

      CREATE TRIGGER IF NOT EXISTS
        trg_ownership_proto_no_update
      BEFORE UPDATE ON fabric_submission_ownership_proto_v3
      BEGIN
        SELECT RAISE(
          ABORT, 'Ownership is immutable'
        );
      END;

      CREATE TRIGGER IF NOT EXISTS
        trg_ownership_proto_no_delete
      BEFORE DELETE ON fabric_submission_ownership_proto_v3
      BEGIN
        SELECT RAISE(
          ABORT, 'Ownership cannot be deleted'
        );
      END;
    `);
  }).immediate();
}

export function claimSubmissionPrototypeV3(
  db,
  {
    referralId,
    documentHash,
    owner,
    transactionId,
    timestamp,
  } = {}
) {
  if (
    !ID.test(referralId || "") ||
    !HASH.test(documentHash || "") ||
    !["legacy", "journal"].includes(owner)
  ) {
    throw new Error("OWNERSHIP_INVALID_INPUT");
  }

  return db.transaction(() => {
    const registry = db.prepare(`
      SELECT document_hash, status
      FROM referral_registry
      WHERE referral_id = ?
    `).get(referralId);

    if (
      !registry ||
      registry.status !== "pending_ledger" ||
      registry.document_hash !== documentHash
    ) {
      throw new Error("OWNERSHIP_REGISTRY_NOT_READY");
    }

    const previousJournal = db.prepare(`
      SELECT referral_id
      FROM fabric_submission_journal_v3
      WHERE referral_id = ?
    `).get(referralId);

    if (previousJournal) {
      throw new Error("OWNERSHIP_EXISTING_JOURNAL");
    }

    const previousOwner = db.prepare(`
      SELECT owner
      FROM fabric_submission_ownership_proto_v3
      WHERE referral_id = ?
    `).get(referralId);

    if (previousOwner) {
      throw new Error("OWNERSHIP_ALREADY_CLAIMED");
    }

    db.prepare(`
      INSERT INTO fabric_submission_ownership_proto_v3
        (referral_id, document_hash, owner)
      VALUES (?, ?, ?)
    `).run(referralId, documentHash, owner);

    if (owner === "journal") {
      // Nested SQLite transaction uses a savepoint.
      // Outer transaction controls final durability.
      prepareFabricSubmissionV3(db, {
        referralId,
        documentHash,
        transactionId,
        timestamp,
      });
    }

    return Object.freeze({
      referralId,
      owner,
      claimed: true,
      allowFabricRetry: false,
      allowRegistryCommit: false,
    });
  }).immediate();
}
