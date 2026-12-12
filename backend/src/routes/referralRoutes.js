import { isReferralAdmissionAllowed } from "../services/productionAcceptanceGuard.js";
import { readSenderReferralStatus } from "../services/referralStatusService.js";
import { Router } from "express";
import db from "../config/database.js";
import {
  createReferralIntent,
} from "../services/referralRegistryService.js";
import {
  storeReferralCiphertext,
} from "../services/referralStorageService.js";
import {
  createReferralAccessGuard,
} from "../middleware/referralAccess.js";

import { createHash } from "node:crypto";
import {
  calculateReferralDocumentHash,
  verifyReferralDocumentHash,
} from "../services/versionedReferralIntegrity.js";
import { minioClient, BUCKET, checkMinio } from "../config/minio.js";
import { requireRole } from "../middleware/auth.js";
import {
  getReferralFromFabric,
  connectFabric,
} from "../services/fabricService.js";
import {
  isProductionAttemptSchemaReady, submitProductionReferral,
} from "../services/productionReferralSubmission.js";

import {
  findAvailableReferralDepartments,
} from "../repositories/referralDepartmentRepository.js";

const router = Router();

router.get(
  "/referrals/:id/status",
  requireRole("org1"),
  (req, res) => {
    const result = readSenderReferralStatus(db, {
      referralId: req.params.id,
      userId: req.user?.userId,
      institutionId: req.user?.institutionId,
    });

    res.set("Cache-Control", "no-store");
    return res.status(result.code).json(result.body);
  },
);


// Demo-only compatibility with the current frontend.
// Legacy referral submission accepts envelope v1.
router.get("/referrals/capabilities", requireRole("org1"), (req, res) => {
  res.set("Cache-Control", "no-store");
  return res.json({ writeEnvelopeVersion: 1 });
});


const validId = (id) => /^[A-Za-z0-9_-]{1,80}$/.test(id);
const objectName = (id) => `referrals/${id}.json`;

function decodeBase64(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error("Format ciphertext Base64 tidak valid.");
  }

  const bytes = Buffer.from(value, "base64");

  if (bytes.length === 0 || bytes.toString("base64") !== value) {
    throw new Error("Ciphertext Base64 tidak valid.");
  }

  return bytes;
}

router.get("/storage/health", async (req, res) => {
  try {
    const exists = await checkMinio();

    res.status(exists ? 200 : 503).json({
      status: exists ? "connected" : "bucket_missing",
      bucket: BUCKET,
    });
  } catch (error) {
    console.error("Storage health:", error.message);
    res.status(503).json({
      status: "disconnected",
    });
  }
});

router.get(
  "/referral-departments",
  ...requireRole("org1"),
  (req, res) => {
    try {
      const departments = findAvailableReferralDepartments(db);

      return res.json({
        status: "success",
        departments,
      });
    } catch (error) {
      console.error("Department discovery failed:", error.message);
      return res.status(503).json({
        error: "Daftar poli tujuan tidak tersedia.",
      });
    }
  },
);

router.post("/referrals", requireRole("org1"), async (req, res) => {

  // Legacy recovery is disabled by default.
  // Explicit authorization alone does not confer production readiness.
  if (
    process.env.NEXUSMED_LEGACY_REFERRAL_WRITE_ENABLED !== "true" ||
    process.env.NEXUSMED_PRODUCTION_REFERRAL_SUBMISSION_ENABLED !== "true" ||
    !isProductionAttemptSchemaReady(db)
  ) {
    return res.status(503).json({
      status: "unavailable",
      reason: "LEGACY_REFERRAL_SUBMISSION_DISABLED",
    });
  }

  // Fail closed: enforce explicit referral admission mode before writes.
  // Acceptance mode allows only the approved synthetic referral ID.
  // Production mode still requires both write gates and schema readiness.
  if (!isReferralAdmissionAllowed(req.body?.referralId)) {
    return res.status(403).json({
      status: "forbidden",
      reason: process.env.NEXUSMED_REFERRAL_ADMISSION_MODE === "production"
        ? "PRODUCTION_REFERRAL_NOT_AUTHORIZED"
        : "ACCEPTANCE_REFERRAL_ID_NOT_AUTHORIZED",
    });
  }

  try {
    const {
      referralId,
      patientId,
      payload,
      targetDepartmentId,
    } = req.body;

    const senderInstitutionId = req.user?.institutionId;
    const receiverInstitutionId = "org2";

    // Legacy Org1 -> Org2 integration only.
    // The sender identity is derived from the server session.
    if (
      senderInstitutionId !== "org1" ||
      req.user?.institution !== "Org1MSP"
    ) {
      return res.status(403).json({
        error: "Institusi pengirim tidak diizinkan.",
      });
    }

    if (
      typeof targetDepartmentId !== "string" ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(targetDepartmentId)
    ) {
      return res.status(400).json({
        error: "Poli tujuan harus dipilih dari daftar resmi.",
      });
    }

    if (!validId(referralId)) {
      return res.status(400).json({
        error: "Referral ID tidak valid.",
      });
    }

    if (
      typeof patientId !== "string" ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(patientId)
    ) {
      return res.status(400).json({
        error: "Patient ID sintetis tidak valid.",
      });
    }

    if (
      !payload ||
      payload.version !== 1 ||
      payload.algorithm !== "AES-256-GCM + ECDH-P256 + HKDF-SHA256" ||
      !payload.ciphertext ||
      !payload.iv ||
      !payload.wrappedKey ||
      !payload.wrapIv ||
      !payload.salt ||
      !payload.ephemeralPublicKey
    ) {
      return res.status(400).json({
        error: "Encrypted payload tidak lengkap.",
      });
    }

    let ciphertext;

    try {
      ciphertext = decodeBase64(payload.ciphertext);
    } catch (error) {
      return res.status(400).json({
        error: error.message,
      });
    }

    const hash = createHash("sha256").update(ciphertext).digest("hex");

    if (
      typeof payload.documentHash !== "string" ||
      hash !== payload.documentHash
    ) {
      return res.status(400).json({
        error: "Hash ciphertext tidak sesuai.",
      });
    }

    const key = objectName(referralId);

    try {
      await minioClient.statObject(BUCKET, key);

      return res.status(409).json({
        error: "Referral ID sudah ada di storage.",
      });
    } catch (error) {
      if (error.code !== "NotFound" && error.code !== "NoSuchKey") {
        throw error;
      }
    }

    try {
      createReferralIntent(db, {
        referralId,
        senderInstitutionId,
        receiverInstitutionId,
        targetDepartmentId,
        documentHash: hash,
      });
    } catch (registryError) {
      if (
        registryError.code?.startsWith("SQLITE_CONSTRAINT") ||
        registryError.message === "INVALID_RECEIVER_DEPARTMENT"
      ) {
        return res.status(409).json({
          error:
            "ID rujukan sudah dipakai atau poli tujuan tidak valid.",
        });
      }

      if (
        registryError.message === "SENDER_NOT_AUTHORIZED" ||
        registryError.message === "INTRA_INSTITUTION_NOT_SUPPORTED"
      ) {
        return res.status(403).json({
          error: "Institusi tidak diizinkan membuat rujukan.",
        });
      }

      throw registryError;
    }

    const document = {
      referralId,
      payload,
      storedAt: new Date().toISOString(),
    };

    const buffer = Buffer.from(JSON.stringify(document));

    const storageResult = await storeReferralCiphertext({
      db,
      minioClient,
      bucket: BUCKET,
      objectKey: key,
      buffer,
      referralId,
    });

    if (!storageResult.ok) {
      return res.status(202).json({
        status: "pending_storage",
        referralId,
        objectKey: key,
        documentHash: hash,
        reason: storageResult.reason,
        message:
          "Status penyimpanan belum terkonfirmasi. " +
          "Jangan kirim ulang sebelum rekonsiliasi.",
      });
    }

    const result = await submitProductionReferral({
      db, gatewayFactory: connectFabric, minioClient, bucket: BUCKET,
      referralId, patientId, documentHash: hash, timestamp: document.storedAt,
    });

    if (result.status !== "committed") {
      return res.status(202).json({
        status: "pending_ledger", referralId, objectKey: key,
        documentHash: hash, reason: result.reason,
        message: "Submission belum terkonfirmasi; jangan kirim ulang. Perlu rekonsiliasi.",
      });
    }

    return res.status(201).json({
      status: "stored_hybrid", referralId, objectKey: key,
      documentHash: hash, transactionId: result.transactionId,
      message: "Ciphertext dan finalitas ledger terverifikasi.",
    });
  } catch (error) {
    console.error("Upload MinIO:", error.message);
    res.status(500).json({
      error: "Gagal menyimpan ciphertext.",
    });
  }
});

router.get(
  "/referrals/:id/verified",
  requireRole("org2"),
  createReferralAccessGuard(db),
  async (req, res) => {
  const { id } = req.params;

  if (!validId(id)) {
    return res.status(400).json({
      status: "invalid_id",
      error: "Referral ID tidak valid.",
    });
  }

  try {
    const stream = await minioClient.getObject(BUCKET, objectName(id));

    const chunks = [];

    for await (const chunk of stream) {
      chunks.push(chunk);
    }

    const document = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    if (
      document.referralId !== id ||
      typeof document.payload?.ciphertext !== "string"
    ) {
      return res.status(422).json({
        status: "invalid_document",
        error: "Struktur dokumen MinIO tidak valid.",
      });
    }

    let calculatedHash;

    try {
      calculatedHash = calculateReferralDocumentHash(
        document.payload
      );
    } catch {
      return res.status(422).json({
        status: "invalid_document",
        error: "Format envelope rujukan tidak valid.",
      });
    }

    let ledger;

    try {
      ledger = await getReferralFromFabric(id);
    } catch (error) {
      console.error("Fabric verification:", error.message);

      return res.status(503).json({
        status: "ledger_unavailable",
        error: "Hash referensi ledger tidak dapat diperoleh.",
      });
    }

    const ledgerHash = ledger.recordHash;
    const payloadHash = document.payload.documentHash;

    let integrityContractValid = false;

    if (
      ledger.referralId === id &&
      calculatedHash === ledgerHash &&
      calculatedHash === payloadHash &&
      calculatedHash === req.referralMetadata.document_hash
    ) {
      try {
        verifyReferralDocumentHash(
          document.payload,
          ledgerHash
        );
        integrityContractValid = true;
      } catch {
        integrityContractValid = false;
      }
    }

    const isValid = integrityContractValid;

    if (!isValid) {
      return res.status(409).json({
        status: "integrity_failed",
        referralId: id,
        calculatedHash,
        ledgerHash,
        payloadHash,
        verified: false,
      });
    }

    return res.status(200).json({
      status: "integrity_verified",
      referralId: id,
      calculatedHash,
      ledgerHash,
      verified: true,
      payload: document.payload,
    });
  } catch (error) {
    if (error.code === "NoSuchKey" || error.code === "NotFound") {
      return res.status(404).json({
        status: "not_found",
        error: "Rujukan tidak ditemukan di MinIO.",
      });
    }

    console.error("Hybrid verification:", error.message);

    return res.status(500).json({
      status: "verification_error",
      error: "Verifikasi integritas gagal diproses.",
    });
  }
  },
);

export default router;
