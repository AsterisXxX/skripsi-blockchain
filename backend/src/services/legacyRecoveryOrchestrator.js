/**
 * Internal-only trusted legacy recovery entrypoint.
 *
 * No HTTP route.
 * No automatic Fabric resubmission.
 */

import {
  discoverVerifiedLegacyTx,
} from "./legacyFabricTxDiscovery.js";

import {
  runLegacyRecoveryCore,
} from "./legacyRecoveryCore.js";

export async function recoverPendingLegacyReferral(
  db,
  referralId,
) {
  return runLegacyRecoveryCore({
    db,
    referralId,
    discoverTx: discoverVerifiedLegacyTx,
  });
}
