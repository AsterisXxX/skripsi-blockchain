
import {
  retrieveFabricBlockV3,
} from "../src/services/fabricBlockRetrievalV3.js";

import {
  verifyFabricJournalEvidenceV3,
} from "../src/services/fabricJournalEvidenceBindingV3.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import {
  verifyFabricCommitEvidenceV3,
} from "../src/services/fabricCommitEvidenceV3.js";

const require = createRequire(import.meta.url);

const fabricProtos = require("fabric-protos");
const { BlockDecoder } = require("fabric-common");

const {
  common,
  protos,
  rwset,
  kvrwset,
  msp,
} = fabricProtos;

const expected = Object.freeze({
  transactionId: "synthetic-tx-protobuf-001",
  referralId: "REF-SYNTH-PROTO-001",
  patientId: "PAT-SYNTH-PROTO-001",
  senderHospitalId: "Org1MSP",
  receiverHospitalId: "Org2MSP",
  documentHash: "a".repeat(64),
  timestamp: "2026-11-18T10:00:00.000Z",
});

function encode(type, value) {
  assert.equal(
    typeof type?.encode,
    "function",
    "Required Fabric protobuf encoder unavailable"
  );

  return Buffer.from(type.encode(value).finish());
}

function syntheticBlock({
  validationCode = 0,
  transactionId = expected.transactionId,
  referralId = expected.referralId,
  writeHash = expected.documentHash,
} = {}) {
  const record = {
    referralId,
    patientId: expected.patientId,
    senderHospitalId: expected.senderHospitalId,
    receiverHospitalId: expected.receiverHospitalId,
    recordHash: writeHash,
    timestamp: expected.timestamp,
    status: "Aktif",
  };

  const writes = encode(kvrwset.KVRWSet, {
    writes: [{
      key: referralId,
      is_delete: false,
      value: Buffer.from(JSON.stringify(record)),
    }],
  });

  const results = encode(rwset.TxReadWriteSet, {
    data_model: 0,
    ns_rwset: [{
      namespace: "rujukan",
      rwset: writes,
    }],
  });

  const event = encode(protos.ChaincodeEvent, {
    chaincode_id: "rujukan",
    tx_id: transactionId,
    event_name: "SyntheticTest",
    payload: Buffer.alloc(0),
  });

  const chaincodeAction = encode(protos.ChaincodeAction, {
    results,
    events: event,
    response: {
      status: 200,
      message: "OK",
    },
    chaincode_id: {
      name: "rujukan",
    },
  });

  const proposalResponsePayload = encode(
    protos.ProposalResponsePayload,
    {
      proposal_hash: Buffer.from("synthetic-proposal"),
      extension: chaincodeAction,
    }
  );

  const invocation = encode(
    protos.ChaincodeInvocationSpec,
    {
      chaincode_spec: {
        type: 1,
        chaincode_id: {
          name: "rujukan",
        },
        input: {
          args: [
            "CreateReferral",
            referralId,
            expected.patientId,
            expected.receiverHospitalId,
            expected.documentHash,
            expected.timestamp,
          ].map(value => Buffer.from(value)),
        },
      },
    }
  );

  const proposalPayload = encode(
    protos.ChaincodeProposalPayload,
    { input: invocation }
  );

  const actionPayload = encode(
    protos.ChaincodeActionPayload,
    {
      chaincode_proposal_payload: proposalPayload,
      action: {
        proposal_response_payload: proposalResponsePayload,
        endorsements: [],
      },
    }
  );

  const serializedIdentity = encode(
    msp.SerializedIdentity,
    {
      mspid: "Org1MSP",
      id_bytes: Buffer.from("synthetic-test-identity"),
    }
  );

  const signatureHeader = encode(
    common.SignatureHeader,
    {
      creator: serializedIdentity,
      nonce: Buffer.from("synthetic-test-nonce"),
    }
  );

  const transaction = encode(protos.Transaction, {
    actions: [{
      header: signatureHeader,
      payload: actionPayload,
    }],
  });

  const channelHeader = encode(
    common.ChannelHeader,
    {
      type: 3,
      channel_id: "referralchannel",
      tx_id: transactionId,
      epoch: 0,
    }
  );

  const payload = encode(common.Payload, {
    header: {
      channel_header: channelHeader,
      signature_header: signatureHeader,
    },
    data: transaction,
  });

  const envelope = encode(common.Envelope, {
    payload,
    signature: Buffer.from("synthetic-signature"),
  });

  const signaturesMetadata = encode(common.Metadata, {
    signatures: [],
  });

  const block = encode(common.Block, {
    header: {
      number: 1,
      previous_hash: Buffer.alloc(32),
      data_hash: Buffer.alloc(32),
    },
    data: {
      data: [envelope],
    },
    metadata: {
      metadata: [
        signaturesMetadata,
        Buffer.alloc(0),
        Buffer.from([validationCode]),
        Buffer.alloc(0),
        Buffer.alloc(0),
      ],
    },
  });

  return block;
}

test("protobuf round-trip produces expected decoder fields", () => {
  const bytes = syntheticBlock();

  assert.ok(Buffer.isBuffer(bytes));
  assert.ok(bytes.length > 0);

  const decoded = BlockDecoder.decode(bytes);

  assert.equal(decoded.data.data.length, 1);
  assert.equal(decoded.metadata.metadata[2][0], 0);

  const envelope = decoded.data.data[0];

  assert.equal(
    envelope.payload.header.channel_header.tx_id,
    expected.transactionId
  );

  assert.equal(
    envelope.payload.header.channel_header.channel_id,
    "referralchannel"
  );

  assert.equal(
    envelope.payload.data.actions.length,
    1
  );
});

test("real protobuf decoder output passes pure verifier", () => {
  const decoded = BlockDecoder.decode(syntheticBlock());

  const result = verifyFabricCommitEvidenceV3({
    block: decoded,
    expected,
  });

  assert.equal(result.verified, true);
  assert.equal(
    result.transactionId,
    expected.transactionId
  );
  assert.equal(result.validationCode, 0);
});

test("invalid protobuf transaction validation fails closed", () => {
  const decoded = BlockDecoder.decode(
    syntheticBlock({ validationCode: 11 })
  );

  assert.throws(
    () => verifyFabricCommitEvidenceV3({
      block: decoded,
      expected,
    }),
    /FABRIC_COMMIT_EVIDENCE_TRANSACTION_NOT_VALID/
  );
});

test("wrong protobuf transaction ID fails closed", () => {
  const decoded = BlockDecoder.decode(
    syntheticBlock({ transactionId: "synthetic-other-tx" })
  );

  assert.throws(
    () => verifyFabricCommitEvidenceV3({
      block: decoded,
      expected,
    }),
    /FABRIC_COMMIT_EVIDENCE_TRANSACTION_NOT_UNIQUE/
  );
});

test("tampered protobuf write value fails closed", () => {
  const decoded = BlockDecoder.decode(
    syntheticBlock({ writeHash: "b".repeat(64) })
  );

  assert.throws(
    () => verifyFabricCommitEvidenceV3({
      block: decoded,
      expected,
    }),
    /FABRIC_COMMIT_EVIDENCE_WRITTEN_RECORD_MISMATCH/
  );
});

test("protobuf verification result excludes patient metadata", () => {
  const decoded = BlockDecoder.decode(syntheticBlock());

  const result = verifyFabricCommitEvidenceV3({
    block: decoded,
    expected,
  });

  const output = JSON.stringify(result);

  assert.equal(output.includes(expected.patientId), false);
  assert.equal(output.includes(expected.documentHash), false);
});


// M15 STEP 16F-20: FULL PROTOBUF PIPELINE

const PIPELINE_TX = "b".repeat(64);

function pipelineEvidence() {
  return {
    registry: {
      referral_id: expected.referralId,
      sender_institution_id: "org1",
      receiver_institution_id: "org2",
      target_department_id: "poli_umum_org2",
      document_hash: expected.documentHash,
      status: "pending_ledger",
      fabric_transaction_id: null,
    },
    journal: {
      referral_id: expected.referralId,
      transaction_id: PIPELINE_TX,
      document_hash: expected.documentHash,
      submission_timestamp: expected.timestamp,
      status: "prepared",
    },
    ledger: {
      referralId: expected.referralId,
      patientId: expected.patientId,
      senderHospitalId: "Org1MSP",
      receiverHospitalId: "Org2MSP",
      recordHash: expected.documentHash,
      timestamp: expected.timestamp,
      status: "Aktif",
    },
  };
}

async function runProtobufPipeline({
  bytes = syntheticBlock({
    transactionId: PIPELINE_TX,
  }),
  transportError = null,
  calls = [],
  evidence = pipelineEvidence(),
} = {}) {
  const contract = {
    async evaluateTransaction(...args) {
      calls.push(args);

      if (transportError) {
        throw transportError;
      }

      return bytes;
    },

    async submitTransaction() {
      throw new Error("FABRIC_SUBMISSION_FORBIDDEN");
    },
  };

  // No decodeBlock injection:
  // use the actual SDK BlockDecoder.decode().
  const block = await retrieveFabricBlockV3({
    contract,
    transactionId: evidence.journal.transaction_id,
  });

  const result = verifyFabricJournalEvidenceV3({
    ...evidence,
    block,
  });

  return { result, calls };
}

test("full protobuf retrieval and evidence binding succeeds", async () => {
  const { result, calls } = await runProtobufPipeline();

  assert.equal(result.evidenceConsistent, true);
  assert.equal(result.transactionId, PIPELINE_TX);
  assert.equal(result.allowRegistryCommit, false);
  assert.equal(result.allowFabricRetry, false);

  assert.deepEqual(calls, [[
    "GetBlockByTxID",
    "referralchannel",
    PIPELINE_TX,
  ]]);
});

test("full pipeline rejects invalid Fabric validation code", async () => {
  await assert.rejects(
    runProtobufPipeline({
      bytes: syntheticBlock({
        transactionId: PIPELINE_TX,
        validationCode: 11,
      }),
    }),
    /FABRIC_COMMIT_EVIDENCE_TRANSACTION_NOT_VALID/
  );
});

test("full pipeline rejects tampered protobuf write hash", async () => {
  await assert.rejects(
    runProtobufPipeline({
      bytes: syntheticBlock({
        transactionId: PIPELINE_TX,
        writeHash: "c".repeat(64),
      }),
    }),
    /FABRIC_COMMIT_EVIDENCE_WRITTEN_RECORD_MISMATCH/
  );
});

test("full pipeline rejects mismatched transaction ID", async () => {
  await assert.rejects(
    runProtobufPipeline({
      bytes: syntheticBlock({
        transactionId: "d".repeat(64),
      }),
    }),
    /FABRIC_COMMIT_EVIDENCE_TRANSACTION_NOT_UNIQUE/
  );
});

test("full pipeline blocks unavailable QSCC", async () => {
  const calls = [];

  await assert.rejects(
    runProtobufPipeline({
      calls,
      transportError: new Error(
        "synthetic-network-failure"
      ),
    }),
    /FABRIC_BLOCK_RETRIEVAL_QUERY_UNAVAILABLE/
  );

  assert.equal(calls.length, 1);
});

test("full pipeline output contains no patient ID or hash", async () => {
  const { result } = await runProtobufPipeline();
  const output = JSON.stringify(result);

  assert.equal(
    output.includes(expected.patientId),
    false
  );

  assert.equal(
    output.includes(expected.documentHash),
    false
  );
});
