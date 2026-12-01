import {
  isLegacyM17LiveRuntime,
} from "../config/m17StagingRuntimeGuard.js";

import {
  inspectReferralReconciliationEligibilityM17,
} from "./referralReconciliationEligibilityM17.js";

import {
  reconcileAndCommitLiveM17,
} from "./fabricLiveRegistryCommitM17.js";

function pending(reason) {
  return Object.freeze({
    status: "pending_evidence",
    reason,
    allowFabricRetry: false,
    allowRegistryCommit: false,
  });
}

/**
 * B03-B — Internal trusted reconciliation runner.
 *
 * No HTTP binding, background worker, Fabric submission,
 * retry, evidence callback, or caller-supplied TxID.
 *
 * A positive eligibility result is NOT commit authorization.
 * The existing finalizer independently verifies evidence
 * and rechecks durable predicates inside BEGIN IMMEDIATE.
 */
export async function runTrustedReconciliationM17({
  db,
  referralId,
} = {}) {
  // Check runtime before querying durable state.
  if (
    !isLegacyM17LiveRuntime(db, {
      requireJournalDisabled: true,
    })
  ) {
    return pending("B03_RUNTIME_REJECTED");
  }

  let eligibility;

  try {
    eligibility =
      inspectReferralReconciliationEligibilityM17(
        db,
        referralId,
      );
  } catch {
    return pending("B03_ELIGIBILITY_UNAVAILABLE");
  }

  if (
    eligibility?.eligible !== true ||
    eligibility.status !== "eligible_for_inspection" ||
    eligibility.referralId !== referralId ||
    eligibility.allowFabricRetry !== false ||
    eligibility.allowRegistryCommit !== false
  ) {
    return pending(
      eligibility?.eligible === false
        ? "B03_DURABLE_EVIDENCE_NOT_ELIGIBLE"
        : "B03_ELIGIBILITY_INVALID"
    );
  }

  let result;

  try {
    result = await reconcileAndCommitLiveM17({
      db,
      referralId,
    });
  } catch {
    return pending("B03_FINALIZER_UNAVAILABLE");
  }

  // Never upgrade an unexpected result into a success.
  if (
    result?.status === "committed" &&
    result.referralId === referralId &&
    result.documentHash === eligibility.documentHash &&
    result.transactionId === eligibility.transactionId &&
    result.allowFabricRetry === false &&
    result.allowRegistryCommit === false
  ) {
    return Object.freeze({
      status: "committed",
      referralId,
      documentHash: result.documentHash,
      transactionId: result.transactionId,
      allowFabricRetry: false,
      allowRegistryCommit: false,
    });
  }

  if (result?.status === "pending_evidence") {
    return pending(
      result.reason ?? "B03_FINALITY_NOT_CONFIRMED"
    );
  }

  return pending("B03_FINALIZER_RESULT_INVALID");
}
