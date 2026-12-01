#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

export NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED=false
export NEXUSMED_M17_STAGING_GATEWAY_ENABLED=false

TESTS=(
  # B05 HTTP acceptance
  tests/m17IsolatedReferralLifecycleE2E.test.js
  tests/m17ReferralLifecycleCrashRecoveryB05.test.js
  tests/m17HttpFileBackedRecoveryB05.test.js
  tests/m17VerifiedReferralReadB05.test.js
  tests/referralStatus.http.test.js
  tests/referralTrustedRunnerRuntimeM17.test.js
  tests/referralTrustedRunnerOrchestrationM17.test.js
  tests/m17BaseSchemaMigration.test.js

  # E2EE and envelope security
  tests/envelopeAADCompatibility.test.js
  tests/envelopeAADV3.test.js
  tests/envelopeIntegrityCompatibility.test.js
  tests/envelopeP256Validation.test.js
  tests/envelopeReceiverBinding.test.js
  tests/referralEnvelopePolicy.test.js
  tests/trustedReceiverKey.test.js

  # Journal durability and safety
  tests/fabricJournalCrashRecoveryV3.test.js
  tests/fabricJournalEvidenceBindingV3.test.js
  tests/fabricJournalSchemaGuardV3.test.js
  tests/fabricJournalGatewayAdapterV3.test.js
  tests/fabricJournalMultiProcessRaceV3.test.js

  # M17 finality and reconciliation
  tests/m17FinalityEvidence.test.js
  tests/m17FinalityReplay.test.js
  tests/m17ReconciliationEvidence.test.js
  tests/m17RegistryFinalityGuard.test.js
  tests/m17CoordinatorContextBinding.test.js
)

echo "=== NEXUSMED M17 B05 REGRESSION ==="
echo "TEST_FILES=${#TESTS[@]}"
echo "REAL_FABRIC_SUBMIT=false"
echo "STAGING_GATEWAY=false"
echo

if [ "${#TESTS[@]}" -ne 25 ]; then
  echo "ERROR: unexpected test manifest size"
  exit 1
fi

for file in "${TESTS[@]}"; do
  if [ ! -f "$file" ]; then
    echo "ERROR: missing test: $file"
    exit 1
  fi
done

node --experimental-test-module-mocks \
  --test "${TESTS[@]}"
