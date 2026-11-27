/**
 * NexusMed M15 - candidate Fabric commit evidence verifier.
 *
 * Input: decoded block from a separately authenticated,
 * trusted Fabric peer.
 *
 * This module does NOT authenticate the block source,
 * verify block signatures, query Fabric, or authorize
 * SQLite transitions.
 *
 * No DB, network, filesystem, or side effects.
 */

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const HASH = /^[a-f0-9]{64}$/;

function fail(reason) {
  throw new Error(`FABRIC_COMMIT_EVIDENCE_${reason}`);
}

function object(value) {
  return value !== null &&
    typeof value === "object" &&
    !Array.isArray(value);
}

function text(value) {
  if (!Buffer.isBuffer(value)) {
    fail("INVALID_ARGUMENT_ENCODING");
  }
  return value.toString("utf8");
}

export function verifyFabricCommitEvidenceV3({
  block,
  expected,
} = {}) {
  if (!object(block) || !object(expected)) {
    fail("INVALID_INPUT");
  }

  const {
    transactionId,
    referralId,
    patientId,
    senderHospitalId,
    receiverHospitalId,
    documentHash,
    timestamp,
  } = expected;

  if (
    typeof transactionId !== "string" ||
    !transactionId ||
    typeof referralId !== "string" ||
    !ID.test(referralId) ||
    typeof patientId !== "string" ||
    !ID.test(patientId) ||
    senderHospitalId !== "Org1MSP" ||
    receiverHospitalId !== "Org2MSP" ||
    typeof documentHash !== "string" ||
    !HASH.test(documentHash) ||
    typeof timestamp !== "string" ||
    !timestamp
  ) {
    fail("INVALID_EXPECTATION");
  }

  const transactions = block.data?.data;
  const validationCodes = block.metadata?.metadata?.[2];

  if (
    !Array.isArray(transactions) ||
    !Array.isArray(validationCodes) ||
    transactions.length === 0 ||
    transactions.length !== validationCodes.length
  ) {
    fail("INVALID_BLOCK_STRUCTURE");
  }

  const matches = [];

  for (let i = 0; i < transactions.length; i++) {
    if (
      transactions[i]?.payload?.header
        ?.channel_header?.tx_id === transactionId
    ) {
      matches.push(i);
    }
  }

  if (matches.length !== 1) {
    fail("TRANSACTION_NOT_UNIQUE");
  }

  const index = matches[0];
  const envelope = transactions[index];
  const header = envelope.payload.header.channel_header;

  if (
    header.channel_id !== "referralchannel" ||
    header.type !== 3
  ) {
    fail("WRONG_CHANNEL_OR_TYPE");
  }

  if (validationCodes[index] !== 0) {
    fail("TRANSACTION_NOT_VALID");
  }

  const actions = envelope.payload?.data?.actions;

  if (!Array.isArray(actions) || actions.length !== 1) {
    fail("INVALID_ACTIONS");
  }

  const action = actions[0];

  const spec = action.payload
    ?.chaincode_proposal_payload
    ?.input
    ?.chaincode_spec;

  const extension = action.payload
    ?.action
    ?.proposal_response_payload
    ?.extension;

  if (
    spec?.chaincode_id?.name !== "rujukan" ||
    extension?.chaincode_id?.name !== "rujukan"
  ) {
    fail("WRONG_CHAINCODE");
  }

  const args = spec.input?.args;

  if (!Array.isArray(args) || args.length !== 6) {
    fail("INVALID_INVOCATION");
  }

  const actualArgs = args.map(text);

  const expectedArgs = [
    "CreateReferral",
    referralId,
    patientId,
    receiverHospitalId,
    documentHash,
    timestamp,
  ];

  if (
    actualArgs.some((value, i) => value !== expectedArgs[i])
  ) {
    fail("INVOCATION_MISMATCH");
  }

  if (extension.response?.status !== 200) {
    fail("CHAINCODE_RESPONSE_NOT_SUCCESSFUL");
  }

  const namespaces = extension.results?.ns_rwset;

  if (!Array.isArray(namespaces)) {
    fail("MISSING_WRITE_SET");
  }

  const referralNamespaces = namespaces.filter(
    (entry) => entry?.namespace === "rujukan"
  );

  if (referralNamespaces.length !== 1) {
    fail("INVALID_REFERRAL_NAMESPACE");
  }

  const writes = referralNamespaces[0]?.rwset?.writes;

  if (
    !Array.isArray(writes) ||
    writes.length !== 1 ||
    writes[0]?.key !== referralId ||
    writes[0]?.is_delete !== false ||
    !Buffer.isBuffer(writes[0]?.value)
  ) {
    fail("INVALID_REFERRAL_WRITE");
  }

  // M15 STEP 16F-22: WRITE-SET SIDE-EFFECT GUARD
  //
  // Other namespaces may contain read-only dependencies,
  // but must not introduce additional writes.
  // Metadata and private-data hashed writes are also
  // excluded from this narrow CreateReferral contract.
  for (const namespace of namespaces) {
    if (
      !object(namespace) ||
      typeof namespace.namespace !== "string" ||
      !object(namespace.rwset)
    ) {
      fail("INVALID_NAMESPACE_STRUCTURE");
    }

    const rwset = namespace.rwset;

    for (const field of ["writes", "metadata_writes"]) {
      const entries = rwset[field];

      if (
        entries !== undefined &&
        !Array.isArray(entries)
      ) {
        fail("INVALID_NAMESPACE_STRUCTURE");
      }
    }

    if (
      namespace.namespace !== "rujukan" &&
      (rwset.writes?.length ?? 0) !== 0
    ) {
      fail("UNEXPECTED_NAMESPACE_WRITE");
    }

    if ((rwset.metadata_writes?.length ?? 0) !== 0) {
      fail("UNEXPECTED_METADATA_WRITE");
    }

    const collections = namespace.collection_hashed_rwset;

    if (
      collections !== undefined &&
      !Array.isArray(collections)
    ) {
      fail("INVALID_NAMESPACE_STRUCTURE");
    }

    if ((collections?.length ?? 0) !== 0) {
      fail("UNEXPECTED_PRIVATE_DATA_EFFECT");
    }
  }

  let stored;

  try {
    stored = JSON.parse(writes[0].value.toString("utf8"));
  } catch {
    fail("INVALID_WRITTEN_RECORD");
  }

  if (
    !object(stored) ||
    stored.referralId !== referralId ||
    stored.patientId !== patientId ||
    stored.senderHospitalId !== senderHospitalId ||
    stored.receiverHospitalId !== receiverHospitalId ||
    stored.recordHash !== documentHash ||
    stored.timestamp !== timestamp ||
    stored.status !== "Aktif"
  ) {
    fail("WRITTEN_RECORD_MISMATCH");
  }

  return Object.freeze({
    verified: true,
    transactionId,
    referralId,
    channelId: "referralchannel",
    chaincodeId: "rujukan",
    transactionIndex: index,
    validationCode: 0,
  });
}
