/**
 * M17 staging submission context.
 *
 * Durable, immutable metadata needed to recover and
 * independently verify a Fabric CreateReferral invocation.
 *
 * No clinical plaintext, encryption keys or ciphertext.
 * Patient IDs must be synthetic/pseudonymous.
 */

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HASH = /^[a-f0-9]{64}$/;

export function migrateSubmissionContextM17(db) {
  return db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS
        fabric_submission_context_m17 (
          referral_id TEXT PRIMARY KEY
            REFERENCES referral_registry(referral_id),
          document_hash TEXT NOT NULL
            CHECK (
              length(document_hash) = 64
              AND document_hash NOT GLOB '*[^0-9a-f]*'
            ),
          patient_id TEXT NOT NULL
            CHECK (
              length(patient_id) BETWEEN 1 AND 80
              AND patient_id NOT GLOB '*[^A-Za-z0-9_-]*'
            ),
          submitted_timestamp TEXT NOT NULL,
          created_at TEXT NOT NULL
            DEFAULT CURRENT_TIMESTAMP
        );

      CREATE TRIGGER IF NOT EXISTS
        trg_m17_submission_context_no_update
      BEFORE UPDATE ON fabric_submission_context_m17
      BEGIN
        SELECT RAISE(ABORT, 'Submission context immutable');
      END;

      CREATE TRIGGER IF NOT EXISTS
        trg_m17_submission_context_no_delete
      BEFORE DELETE ON fabric_submission_context_m17
      BEGIN
        SELECT RAISE(ABORT, 'Submission context undeletable');
      END;
    `);
  }).immediate();
}

export function persistSubmissionContextM17(
  db,
  {
    referralId,
    documentHash,
    patientId,
    timestamp,
  } = {}
) {
  if (
    !ID.test(referralId ?? "") ||
    !HASH.test(documentHash ?? "") ||
    !ID.test(patientId ?? "") ||
    typeof timestamp !== "string" ||
    !Number.isFinite(Date.parse(timestamp)) ||
    new Date(timestamp).toISOString() !== timestamp
  ) {
    throw new Error("M17_CONTEXT_INVALID_INPUT");
  }

  return db.transaction(() => {
    const row = db.prepare(`
      SELECT
        r.status,
        r.document_hash,
        a.document_hash AS admission_hash
      FROM referral_registry r
      LEFT JOIN fabric_submission_admission_candidate_v3 a
        ON a.referral_id = r.referral_id
      WHERE r.referral_id = ?
    `).get(referralId);

    if (
      !row ||
      row.status !== "pending_ledger" ||
      row.document_hash !== documentHash ||
      row.admission_hash !== documentHash
    ) {
      throw new Error("M17_CONTEXT_REGISTRY_NOT_READY");
    }

    // Refuse late metadata enrollment after a TxID claim.
    const owner = db.prepare(`
      SELECT 1
      FROM fabric_submission_ownership_txid_candidate_v3
      WHERE referral_id = ?
    `).get(referralId);

    if (owner) {
      throw new Error("M17_CONTEXT_OWNERSHIP_ALREADY_EXISTS");
    }

    const result = db.prepare(`
      INSERT INTO fabric_submission_context_m17
        (
          referral_id,
          document_hash,
          patient_id,
          submitted_timestamp
        )
      VALUES (?, ?, ?, ?)
    `).run(
      referralId,
      documentHash,
      patientId,
      timestamp
    );

    if (result.changes !== 1) {
      throw new Error("M17_CONTEXT_PERSIST_FAILED");
    }

    return Object.freeze({
      status: "persisted",
      referralId,
      allowFabricRetry: false,
      allowRegistryCommit: false,
    });
  }).immediate();
}
