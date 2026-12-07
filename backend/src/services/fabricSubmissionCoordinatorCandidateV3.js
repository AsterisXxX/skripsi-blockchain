/**
 * M15 isolated unified submission coordinator candidate.
 *
 * No production wiring, SDK imports, Gateway factory,
 * automatic migration, retry, or registry commit.
 *
 * The caller supplies an isolated database and contract.
 */

import {
  claimAdmittedSubmissionCandidateV3,
} from "./fabricAdmissionCandidateV3.js";

import {
  evaluateFabricJournalPolicyV3,
} from "./fabricJournalIntegrationPolicyV3.js";

import {
  claimUbuntuM17StrictCandidate,
} from "./m17UbuntuStrictClaimCandidate.js";

import {
  isUbuntuM17HostRuntime,
} from "../config/m17StagingRuntimeGuard.js";

const OWNERS = new Set(["legacy", "journal"]);
const CLAIM_POLICIES = new Set(["existing", "ubuntu_strict"]);

export async function coordinateFabricSubmissionCandidateV3({
  db,
  contract,
  owner,
  referralId,
  patientId,
  receiverId = "Org2MSP",
  documentHash,
  timestamp,
  storageConfirmed = false,
  claimPolicy = "existing",
} = {}) {
  if (
    !db ||
    typeof db.prepare !== "function" ||
    !contract ||
    typeof contract.createTransaction !== "function" ||
    !OWNERS.has(owner) ||
    !CLAIM_POLICIES.has(claimPolicy) ||
    typeof patientId !== "string" ||
    !/^[A-Za-z0-9_-]{1,80}$/.test(patientId) ||
    receiverId !== "Org2MSP" ||
    storageConfirmed !== true
  ) {
    throw new Error("COORDINATOR_PRECONDITION_FAILED");
  }

  // No live submission is authorized on the Ubuntu host.
  // This candidate integration is development/offline only.
  if (isUbuntuM17HostRuntime()) {
    throw new Error("M17_UBUNTU_LIVE_SUBMISSION_NOT_AUTHORIZED");
  }

  // M17: verify independently persisted submission
  // metadata before creating a Fabric transaction.
  const requireContext =
    claimPolicy === "ubuntu_strict" ||
    process.env.NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED === "true" ||
    process.env.NEXUSMED_M17_STAGING_GATEWAY_ENABLED === "true";

  if (requireContext) {
    let context;

    try {
      context = db.prepare(`
        SELECT
          c.document_hash,
          c.patient_id,
          c.submitted_timestamp,
          r.status,
          r.document_hash AS registry_hash,
          a.document_hash AS admission_hash
        FROM fabric_submission_context_m17 c
        JOIN referral_registry r
          ON r.referral_id = c.referral_id
        JOIN fabric_submission_admission_candidate_v3 a
          ON a.referral_id = c.referral_id
        WHERE c.referral_id = ?
      `).get(referralId);
    } catch {
      throw new Error("M17_CONTEXT_UNAVAILABLE");
    }

    if (
      !context ||
      context.status !== "pending_ledger" ||
      context.document_hash !== documentHash ||
      context.registry_hash !== documentHash ||
      context.admission_hash !== documentHash ||
      context.patient_id !== patientId ||
      context.submitted_timestamp !== timestamp
    ) {
      throw new Error("M17_CONTEXT_MISMATCH");
    }
  }

  const transaction = contract.createTransaction(
    "CreateReferral"
  );

  if (
    !transaction ||
    typeof transaction.getTransactionId !== "function" ||
    typeof transaction.setEndorsingOrganizations !== "function" ||
    typeof transaction.submit !== "function"
  ) {
    throw new Error("COORDINATOR_INVALID_TRANSACTION");
  }

  transaction.setEndorsingOrganizations(
    "Org1MSP",
    "Org2MSP"
  );

  const transactionId = transaction.getTransactionId();

  if (owner === "journal") {
    const registry = db.prepare(`
      SELECT referral_id, document_hash, status
      FROM referral_registry
      WHERE referral_id = ?
    `).get(referralId);

    evaluateFabricJournalPolicyV3({
      mode: "prepare_only",
      referralId,
      transactionId,
      documentHash,
      timestamp,
      registry,
      storageConfirmed,
    });
  }

  // Mandatory durable preparation before submission.
  // Claim failure must propagate without submitting.
  const claimInput = {
    referralId,
    documentHash,
    patientId,
    owner,
    transactionId,
    timestamp,
  };

  const claim = claimPolicy === "ubuntu_strict"
    ? claimUbuntuM17StrictCandidate(db, claimInput)
    : claimAdmittedSubmissionCandidateV3(db, claimInput);

  if (
    claim.status !== "claimed" ||
    claim.transactionId !== transactionId
  ) {
    throw new Error("COORDINATOR_CLAIM_MISMATCH");
  }

  // No SQLite transaction spans the external operation.
  try {
    await transaction.submit(
      referralId,
      patientId,
      receiverId,
      documentHash,
      timestamp
    );
  } catch {
    // The submission may have reached Fabric.
    // The durable claim remains unchanged.
    throw new Error("COORDINATOR_SUBMISSION_UNCONFIRMED");
  }

  return Object.freeze({
    referralId,
    transactionId,
    owner,
    status: "pending_evidence",
    allowFabricRetry: false,
    allowRegistryCommit: false,
  });
}
