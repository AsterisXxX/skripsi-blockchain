/**
 * B01 — Read-only sender referral status.
 * No Fabric, MinIO, submission or database writes.
 */

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const TXID = /^[a-fA-F0-9]{64}$/;

export function readSenderReferralStatus(
  db,
  { referralId, userId, institutionId } = {},
) {
  if (!ID.test(referralId ?? "")) {
    return {
      code: 400,
      body: { status: "invalid_id" },
    };
  }

  if (
    !ID.test(userId ?? "") ||
    !ID.test(institutionId ?? "")
  ) {
    return {
      code: 403,
      body: { status: "forbidden" },
    };
  }

  try {
    // Both user and referral ownership are checked in SQLite.
    // Unauthorized and missing records share a response.
    const record = db.prepare(`
      SELECT
        r.referral_id,
        r.status,
        r.document_hash,
        r.fabric_transaction_id
      FROM referral_registry r
      JOIN users u
        ON u.institution_id = r.sender_institution_id
      WHERE r.referral_id = ?
        AND r.sender_institution_id = ?
        AND u.id = ?
        AND u.status = 'active'
      LIMIT 1
    `).get(referralId, institutionId, userId);

    if (!record) {
      return {
        code: 404,
        body: { status: "not_found" },
      };
    }

    if (
      record.status !== "pending_storage" &&
      record.status !== "pending_ledger" &&
      record.status !== "committed"
    ) {
      return {
        code: 503,
        body: { status: "unavailable" },
      };
    }

    if (
      record.status === "committed" &&
      !TXID.test(record.fabric_transaction_id ?? "")
    ) {
      return {
        code: 503,
        body: { status: "unavailable" },
      };
    }

    return {
      code: 200,
      body: {
        status: record.status,
        referralId: record.referral_id,
        ...(record.status === "committed"
          ? { transactionId: record.fabric_transaction_id }
          : {}),
      },
    };
  } catch {
    return {
      code: 503,
      body: { status: "unavailable" },
    };
  }
}
