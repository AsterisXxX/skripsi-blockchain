import test, { mock } from "node:test";
import assert from "node:assert/strict";

mock.module(
  new URL("../src/config/m17StagingRuntimeGuard.js", import.meta.url),
  {
    namedExports: {
      isUbuntuM17HostRuntime: () => true,
    },
  },
);

const {
  coordinateFabricSubmissionCandidateV3,
} = await import(
  "../src/services/fabricSubmissionCoordinatorCandidateV3.js"
);

for (const claimPolicy of ["existing", "ubuntu_strict"]) {
  test(`Ubuntu host denies ${claimPolicy} before all side effects`, async () => {
    const calls = {
      database: 0,
      createTransaction: 0,
      submit: 0,
    };

    const db = {
      prepare() {
        calls.database++;
        throw new Error("DATABASE_MUST_NOT_BE_REACHED");
      },
      transaction() {
        calls.database++;
        throw new Error("DATABASE_WRITE_MUST_NOT_BE_REACHED");
      },
    };

    const contract = {
      createTransaction() {
        calls.createTransaction++;
        throw new Error("FABRIC_MUST_NOT_BE_REACHED");
      },
    };

    await assert.rejects(
      coordinateFabricSubmissionCandidateV3({
        db,
        contract,
        owner: "legacy",
        claimPolicy,
        referralId: "M17HOSTDENIAL001",
        patientId: "SYNTHETIC001",
        receiverId: "Org2MSP",
        documentHash: "a".repeat(64),
        timestamp: "2026-12-01T12:00:00.000Z",
        storageConfirmed: true,
      }),
      /M17_UBUNTU_LIVE_SUBMISSION_NOT_AUTHORIZED/,
    );

    assert.deepEqual(calls, {
      database: 0,
      createTransaction: 0,
      submit: 0,
    });

    console.log(
      `HOST_DENIAL_${claimPolicy.toUpperCase()}=PASS`
    );
  });
}
