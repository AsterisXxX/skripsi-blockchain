import test from "node:test";
import assert from "node:assert/strict";

import {
  verifyFabricJournalEvidenceV3 as verify,
} from "../src/services/fabricJournalEvidenceBindingV3.js";

const REF = "REF-SYNTH-001";
const PAT = "PAT-SYNTH-001";
const HASH = "a".repeat(64);
const TX = "b".repeat(64);
const TIME = "2026-11-18T10:00:00.000Z";

function fixture() {
  const record = {
    referralId: REF,
    patientId: PAT,
    senderHospitalId: "Org1MSP",
    receiverHospitalId: "Org2MSP",
    recordHash: HASH,
    timestamp: TIME,
    status: "Aktif",
  };

  const args = [
    "CreateReferral",
    REF,
    PAT,
    "Org2MSP",
    HASH,
    TIME,
  ].map(value => Buffer.from(value));

  return {
    registry: {
      referral_id: REF,
      sender_institution_id: "org1",
      receiver_institution_id: "org2",
      target_department_id: "poli_umum_org2",
      document_hash: HASH,
      status: "pending_ledger",
      fabric_transaction_id: null,
    },
    journal: {
      referral_id: REF,
      transaction_id: TX,
      document_hash: HASH,
      submission_timestamp: TIME,
      status: "prepared",
    },
    ledger: { ...record },
    block: {
      data: {
        data: [{
          payload: {
            header: {
              channel_header: {
                tx_id: TX,
                channel_id: "referralchannel",
                type: 3,
              },
            },
            data: {
              actions: [{
                payload: {
                  chaincode_proposal_payload: {
                    input: {
                      chaincode_spec: {
                        chaincode_id: {
                          name: "rujukan",
                        },
                        input: { args },
                      },
                    },
                  },
                  action: {
                    proposal_response_payload: {
                      extension: {
                        chaincode_id: {
                          name: "rujukan",
                        },
                        response: { status: 200 },
                        results: {
                          ns_rwset: [{
                            namespace: "rujukan",
                            rwset: {
                              writes: [{
                                key: REF,
                                is_delete: false,
                                value: Buffer.from(
                                  JSON.stringify(record)
                                ),
                              }],
                            },
                          }],
                        },
                      },
                    },
                  },
                },
              }],
            },
          },
        }],
      },
      metadata: {
        metadata: [null, null, [0]],
      },
    },
  };
}

function reject(change, reason) {
  const input = fixture();
  change(input);

  assert.throws(
    () => verify(input),
    new RegExp(`FABRIC_JOURNAL_EVIDENCE_${reason}`)
  );
}

test("matching journal, ledger and block accepted", () => {
  const result = verify(fixture());

  assert.equal(result.evidenceConsistent, true);
  assert.equal(result.transactionId, TX);
  assert.equal(result.registryStatus, "pending_ledger");
  assert.equal(result.allowRegistryCommit, false);
  assert.equal(result.allowFabricRetry, false);
});

test("wrong journal TxID rejected", () => {
  const input = fixture();
  input.journal.transaction_id = "c".repeat(64);

  assert.throws(
    () => verify(input),
    /FABRIC_COMMIT_EVIDENCE_TRANSACTION_NOT_UNIQUE/
  );
});

test("wrong journal referral ID rejected", () => {
  reject(
    x => x.journal.referral_id = "REF-OTHER",
    "JOURNAL_MISMATCH"
  );
});

test("wrong journal hash rejected", () => {
  reject(
    x => x.journal.document_hash = "c".repeat(64),
    "JOURNAL_MISMATCH"
  );
});

test("wrong ledger patient rejected by invocation", () => {
  const input = fixture();
  input.ledger.patientId = "PAT-OTHER";

  assert.throws(
    () => verify(input),
    /FABRIC_COMMIT_EVIDENCE_INVOCATION_MISMATCH/
  );
});

test("wrong ledger sender rejected", () => {
  reject(
    x => x.ledger.senderHospitalId = "Org3MSP",
    "LEDGER_CONTEXT_MISMATCH"
  );
});

test("wrong ledger hash rejected", () => {
  reject(
    x => x.ledger.recordHash = "c".repeat(64),
    "LEDGER_CONTEXT_MISMATCH"
  );
});

test("timestamp drift rejected", () => {
  reject(
    x => x.ledger.timestamp =
      "2026-11-18T11:00:00.000Z",
    "LEDGER_CONTEXT_MISMATCH"
  );
});

test("invalid Fabric transaction rejected", () => {
  const input = fixture();
  input.block.metadata.metadata[2][0] = 11;

  assert.throws(
    () => verify(input),
    /FABRIC_COMMIT_EVIDENCE_TRANSACTION_NOT_VALID/
  );
});

test("pending_storage registry rejected", () => {
  reject(
    x => x.registry.status = "pending_storage",
    "INVALID_REGISTRY"
  );
});

test("committed registry with matching TxID accepted", () => {
  const input = fixture();
  input.registry.status = "committed";
  input.registry.fabric_transaction_id = TX;

  const result = verify(input);

  assert.equal(result.evidenceConsistent, true);
  assert.equal(result.allowRegistryCommit, false);
});

test("committed registry with wrong TxID rejected", () => {
  reject(x => {
    x.registry.status = "committed";
    x.registry.fabric_transaction_id = "d".repeat(64);
  }, "COMMITTED_TXID_MISMATCH");
});

test("missing journal rejected", () => {
  reject(
    x => x.journal = null,
    "MISSING_TRUSTED_INPUT"
  );
});

test("result excludes patient ID and hash", () => {
  const result = verify(fixture());
  const output = JSON.stringify(result);

  assert.equal(output.includes(PAT), false);
  assert.equal(output.includes(HASH), false);
});

test("inputs remain unchanged", () => {
  const input = fixture();
  const before = JSON.stringify(input);

  verify(input);

  assert.equal(JSON.stringify(input), before);
});
