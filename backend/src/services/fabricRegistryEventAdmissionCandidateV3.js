/**
 * M15 offline registry-event admission experiment.
 *
 * Explicit migration only. Requires admission table.
 * No historical backfill, automatic startup execution,
 * production wiring or SDK usage.
 *
 * This trigger is NOT protection against unrestricted
 * SQL writers or schema modification.
 *
 * Incompatible with the earlier manual-insert wrapper
 * until that wrapper is redesigned.
 */

export function installRegistryEventAdmissionCandidateV3(db) {
  if (
    !db ||
    typeof db.transaction !== "function" ||
    typeof db.prepare !== "function"
  ) {
    throw new Error("EVENT_ADMISSION_INVALID_DATABASE");
  }

  return db.transaction(() => {
    const columns = new Set(
      db.prepare(
        "PRAGMA table_info(referral_registry)"
      ).all().map(row => row.name)
    );

    for (const name of [
      "referral_id",
      "document_hash",
      "status",
    ]) {
      if (!columns.has(name)) {
        throw new Error(
          "EVENT_ADMISSION_REGISTRY_SCHEMA_MISMATCH"
        );
      }
    }

    const admission = db.prepare(`
      SELECT name
      FROM sqlite_master
      WHERE type = 'table'
        AND name =
          'fabric_submission_admission_candidate_v3'
    `).get();

    if (!admission) {
      throw new Error(
        "EVENT_ADMISSION_TABLE_NOT_MIGRATED"
      );
    }

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS
        trg_registry_event_admission_candidate_v3
      AFTER INSERT ON referral_registry
      WHEN NEW.status = 'pending_storage'
      BEGIN
        INSERT INTO
          fabric_submission_admission_candidate_v3
          (referral_id, document_hash)
        VALUES (
          NEW.referral_id,
          NEW.document_hash
        );
      END;
    `);

    return Object.freeze({
      installed: true,
      historicalBackfill: false,
      productionReady: false,
    });
  }).immediate();
}
