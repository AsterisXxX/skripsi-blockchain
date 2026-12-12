/**
 * Production referral submission: one durable attempt, no automatic resubmission.
 * This is deliberately separate from the M17 staging Gateway and runtime flags.
 * Schema is explicitly migrated by scripts/migrate-production-referral-attempts.mjs.
 */
import { verifyReferralDocumentHash } from "./versionedReferralIntegrity.js";
import { replayFabricFinalityM17 } from "./fabricFinalityReplayM17.js";

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HEX = /^[a-f0-9]{64}$/;
const MAX_STORAGE_BYTES = 1024 * 1024;

export function migrateProductionReferralAttempts(db) {
  if (!db || typeof db.transaction !== "function") throw new Error("DB_REQUIRED");
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS production_referral_attempts (
        referral_id TEXT PRIMARY KEY REFERENCES referral_registry(referral_id),
        document_hash TEXT NOT NULL CHECK(length(document_hash)=64 AND document_hash NOT GLOB '*[^0-9a-f]*'),
        patient_id TEXT NOT NULL CHECK(length(patient_id) BETWEEN 1 AND 80 AND patient_id NOT GLOB '*[^A-Za-z0-9_-]*'),
        submission_timestamp TEXT NOT NULL,
        transaction_id TEXT NOT NULL UNIQUE CHECK(length(transaction_id)=64 AND transaction_id NOT GLOB '*[^0-9a-f]*'),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TRIGGER IF NOT EXISTS production_attempt_no_update
        BEFORE UPDATE ON production_referral_attempts
        BEGIN SELECT RAISE(ABORT, 'Production attempt immutable'); END;
      CREATE TRIGGER IF NOT EXISTS production_attempt_no_delete
        BEFORE DELETE ON production_referral_attempts
        BEGIN SELECT RAISE(ABORT, 'Production attempt undeletable'); END;
    `);
  }).immediate();
}

export function isProductionAttemptSchemaReady(db) {
  try {
    const names = ["production_referral_attempts", "referral_registry"];
    return names.every(name => Boolean(db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"
    ).get(name))) && ["production_attempt_no_update", "production_attempt_no_delete"]
      .every(name => Boolean(db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?"
      ).get(name)));
  } catch { return false; }
}

/** Record an immutable TxID prior to any external Fabric submit. */
export function claimProductionAttempt(db, {referralId, documentHash, patientId, timestamp, transactionId}) {
  if (!ID.test(referralId ?? "") || !HEX.test(documentHash ?? "") ||
      !ID.test(patientId ?? "") || !HEX.test(transactionId ?? "") ||
      typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp))) {
    throw new Error("INVALID_PRODUCTION_ATTEMPT");
  }
  if (!isProductionAttemptSchemaReady(db)) throw new Error("PRODUCTION_ATTEMPT_SCHEMA_NOT_READY");
  return db.transaction(() => {
    const record = db.prepare(`SELECT status, document_hash, fabric_transaction_id
      FROM referral_registry WHERE referral_id=?`).get(referralId);
    if (record?.status !== "pending_ledger" || record.document_hash !== documentHash ||
        record.fabric_transaction_id !== null) throw new Error("REGISTRY_NOT_READY");
    db.prepare(`INSERT INTO production_referral_attempts
      (referral_id, document_hash, patient_id, submission_timestamp, transaction_id)
      VALUES (?, ?, ?, ?, ?)`).run(referralId, documentHash, patientId, timestamp, transactionId);
    return Object.freeze({referralId, transactionId, status: "claimed"});
  }).immediate();
}

async function loadStoredDocument(minioClient, bucket, referralId) {
  const stream = await minioClient.getObject(bucket, `referrals/${referralId}.json`);
  let size = 0;
  const chunks = [];
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > MAX_STORAGE_BYTES) throw new Error("STORAGE_DOCUMENT_TOO_LARGE");
      chunks.push(chunk);
    }
  } catch (error) { stream.destroy?.(); throw error; }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const pending = (reason, referralId) => Object.freeze({
  status: "pending_evidence", reason, referralId,
  allowFabricRetry: false, allowRegistryCommit: false,
});

/**
 * Reconcile a previously prepared attempt using actual full Fabric block replay.
 * No transaction submission occurs here. The same method is used after submit.
 * Caller provides trusted server-side connection and storage only (never HTTP input).
 */
export async function reconcileProductionAttempt({db, referralId, gatewayFactory, minioClient, bucket}) {
  if (!ID.test(referralId ?? "") || !isProductionAttemptSchemaReady(db)) {
    return pending("INVALID_INPUT_OR_SCHEMA", referralId);
  }
  const row = db.prepare(`SELECT a.referral_id, a.document_hash, a.patient_id,
      a.submission_timestamp, a.transaction_id, r.status, r.document_hash AS registry_hash,
      r.fabric_transaction_id FROM production_referral_attempts a
      JOIN referral_registry r ON r.referral_id=a.referral_id WHERE a.referral_id=?`).get(referralId);
  if (!row) return pending("ATTEMPT_MISSING", referralId);
  if (row.status === "committed" && row.fabric_transaction_id === row.transaction_id)
    return Object.freeze({status:"committed", referralId, transactionId:row.transaction_id});
  if (row.status !== "pending_ledger" || row.fabric_transaction_id !== null ||
      row.registry_hash !== row.document_hash) return pending("REGISTRY_STATE_CONFLICT", referralId);

  let document;
  try {
    document = await loadStoredDocument(minioClient, bucket, referralId);
    if (document?.referralId !== referralId ||
        document.storedAt !== row.submission_timestamp ||
        verifyReferralDocumentHash(document.payload, row.document_hash)?.verified !== true)
      return pending("STORAGE_MISMATCH", referralId);
  } catch { return pending("STORAGE_UNCONFIRMED", referralId); }

  let gateway;
  try {
    gateway = await gatewayFactory();
    const network = await gateway.getNetwork("referralchannel");
    const expected = {
      referralId, patientId:row.patient_id, receiverId:"Org2MSP",
      documentHash:row.document_hash, timestamp:row.submission_timestamp,
      transactionId:row.transaction_id,
    };
    const evidence = await replayFabricFinalityM17({
      network, expected, startBlock:0, timeoutMs:15000, maxBlocks:10000,
    });
    if (evidence?.status !== "verified" || evidence.transactionId !== row.transaction_id)
      return pending("FABRIC_FINALITY_UNCONFIRMED", referralId);
    const result = await network.getContract("rujukan")
      .evaluateTransaction("GetReferral", referralId);
    const ledger = JSON.parse(Buffer.from(result).toString("utf8"));
    if (ledger.referralId !== referralId || ledger.patientId !== row.patient_id ||
        ledger.senderHospitalId !== "Org1MSP" || ledger.receiverHospitalId !== "Org2MSP" ||
        ledger.recordHash !== row.document_hash ||
        ledger.timestamp !== row.submission_timestamp || ledger.status !== "Aktif")
      return pending("LEDGER_METADATA_MISMATCH", referralId);
  } catch { return pending("FABRIC_EVIDENCE_UNAVAILABLE", referralId); }
  finally { try { await gateway?.disconnect(); } catch {} }

  try {
    return db.transaction(() => {
      const changed = db.prepare(`UPDATE referral_registry SET status='committed',
        fabric_transaction_id=?, updated_at=CURRENT_TIMESTAMP WHERE referral_id=?
        AND status='pending_ledger' AND fabric_transaction_id IS NULL AND document_hash=?
        AND EXISTS (SELECT 1 FROM production_referral_attempts a
          WHERE a.referral_id=referral_registry.referral_id
            AND a.document_hash=referral_registry.document_hash
            AND a.transaction_id=?)`).run(row.transaction_id, referralId, row.document_hash, row.transaction_id);
      if (changed.changes !== 1) throw new Error("COMMIT_CONFLICT");
      const reread = db.prepare(`SELECT status, fabric_transaction_id FROM referral_registry
        WHERE referral_id=?`).get(referralId);
      if (reread?.status !== "committed" || reread.fabric_transaction_id !== row.transaction_id)
        throw new Error("COMMIT_READBACK_FAILED");
      return Object.freeze({status:"committed", referralId, transactionId:row.transaction_id});
    }).immediate();
  } catch { return pending("SQLITE_FINALIZATION_UNCONFIRMED", referralId); }
}

/** Single attempt: claim BEFORE submit; ambiguous outcomes can only be reconciled. */
export async function submitProductionReferral({db, gatewayFactory, minioClient, bucket,
  referralId, patientId, documentHash, timestamp}) {
  if (!isProductionAttemptSchemaReady(db)) return pending("SCHEMA_NOT_READY", referralId);
  let gateway;
  try {
    gateway = await gatewayFactory();
    const network = await gateway.getNetwork("referralchannel");
    const tx = network.getContract("rujukan").createTransaction("CreateReferral");
    tx.setEndorsingOrganizations("Org1MSP", "Org2MSP");
    const transactionId = tx.getTransactionId();
    claimProductionAttempt(db, {referralId, documentHash, patientId, timestamp, transactionId});
    try {
      await tx.submit(referralId, patientId, "Org2MSP", documentHash, timestamp);
    } catch {
      return pending("SUBMISSION_UNCONFIRMED_RECONCILE_ONLY", referralId);
    }
  } catch {
    return pending("SUBMISSION_NOT_AUTHORIZED_OR_UNAVAILABLE", referralId);
  } finally { try { await gateway?.disconnect(); } catch {} }
  return reconcileProductionAttempt({db, referralId, gatewayFactory, minioClient, bucket});
}
