import test from "node:test";
import assert from "node:assert/strict";

import {
  retrieveFabricBlockV3,
} from "../src/services/fabricBlockRetrievalV3.js";

import {
  verifyFabricJournalEvidenceV3,
} from "../src/services/fabricJournalEvidenceBindingV3.js";

const REF = "REF-SYNTH-019";
const PAT = "PAT-SYNTH-019";
const TX = "b".repeat(64);
const HASH = "a".repeat(64);
const TIME = "2026-11-18T10:00:00.000Z";

const BYTES = Buffer.from("synthetic-block-019");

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
                        chaincode_id: { name: "rujukan" },
                        input: {
                          args: [
                            "CreateReferral",
                            REF,
                            PAT,
                            "Org2MSP",
                            HASH,
                            TIME,
                          ].map(v => Buffer.from(v)),
                        },
                      },
                    },
                  },
                  action: {
                    proposal_response_payload: {
                      extension: {
                        chaincode_id: { name: "rujukan" },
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

function contract({
  calls,
  error = null,
} = {}) {
  return {
    async evaluateTransaction(...args) {
      calls?.push(args);
      if (error) throw error;
      return BYTES;
    },

    async submitTransaction() {
      throw new Error("SUBMISSION_FORBIDDEN");
    },
  };
}

async function run(input, options = {}) {
  const block = await retrieveFabricBlockV3({
    contract: contract(options),
    transactionId: input.journal.transaction_id,
    decodeBlock: bytes => {
      assert.deepEqual(bytes, BYTES);
      return input.block;
    },
  });

  return verifyFabricJournalEvidenceV3({
    registry: input.registry,
    journal: input.journal,
    ledger: input.ledger,
    block,
  });
}

test("retrieval and evidence binding succeed offline", async () => {
  const calls = [];
  const result = await run(fixture(), { calls });

  assert.equal(result.evidenceConsistent, true);
  assert.equal(result.allowRegistryCommit, false);
  assert.equal(result.allowFabricRetry, false);

  assert.deepEqual(calls, [[
    "GetBlockByTxID",
    "referralchannel",
    TX,
  ]]);
});

test("invalid block validation code fails closed", async () => {
  const input = fixture();
  input.block.metadata.metadata[2][0] = 11;

  await assert.rejects(
    run(input),
    /FABRIC_COMMIT_EVIDENCE_TRANSACTION_NOT_VALID/
  );
});

test("journal TxID and returned block must match", async () => {
  const input = fixture();
  input.block.data.data[0]
    .payload.header.channel_header.tx_id = "c".repeat(64);

  await assert.rejects(
    run(input),
    /FABRIC_COMMIT_EVIDENCE_TRANSACTION_NOT_UNIQUE/
  );
});

test("tampered ledger hash fails closed", async () => {
  const input = fixture();
  input.ledger.recordHash = "d".repeat(64);

  await assert.rejects(
    run(input),
    /FABRIC_JOURNAL_EVIDENCE_LEDGER_CONTEXT_MISMATCH/
  );
});

test("tampered write set fails closed", async () => {
  const input = fixture();

  const write = input.block.data.data[0]
    .payload.data.actions[0].payload.action
    .proposal_response_payload.extension
    .results.ns_rwset[0].rwset.writes[0];

  const stored = JSON.parse(write.value.toString());
  stored.recordHash = "e".repeat(64);
  write.value = Buffer.from(JSON.stringify(stored));

  await assert.rejects(
    run(input),
    /FABRIC_COMMIT_EVIDENCE_WRITTEN_RECORD_MISMATCH/
  );
});

test("QSCC transport failure never reaches verifier", async () => {
  const input = fixture();

  await assert.rejects(
    run(input, {
      error: new Error("synthetic-network-error"),
    }),
    /FABRIC_BLOCK_RETRIEVAL_QUERY_UNAVAILABLE/
  );
});

test("result contains no patient ID or document hash", async () => {
  const result = await run(fixture());
  const output = JSON.stringify(result);

  assert.equal(output.includes(PAT), false);
  assert.equal(output.includes(HASH), false);
});

test("input evidence is not mutated", async () => {
  const input = fixture();
  const before = JSON.stringify(input);

  await run(input);

  assert.equal(JSON.stringify(input), before);
});
