import path from "node:path";

import {
  inspectReconciliationEvidenceM17,
} from "./fabricReconciliationEvidenceM17.js";

import {
  replayFabricFinalityM17,
} from "./fabricFinalityReplayM17.js";

import {
  createJournalGatewayV3,
} from "./fabricJournalGatewayFactoryV3.js";

import {
  minioClient,
  BUCKET,
} from "../config/minio.js";

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_DOCUMENT_BYTES = 1024 * 1024;

function pending(reason) {
  return Object.freeze({
    status: "pending_evidence",
    reason,
    allowRegistryCommit: false,
    allowFabricRetry: false,
  });
}

function allowedRuntime(db) {
  return (
    process.env.NODE_ENV === "staging" &&
    process.env.WSL_DISTRO_NAME === "NEXUSMED-M17" &&
    process.env.HOME ===
      "/home/nexus/nexusmed-m17/data/backend-home" &&
    process.env.NEXUSMED_M17_STAGING_GATEWAY_ENABLED ===
      "true" &&
    process.env.NEXUSMED_M17_STAGING_DATABASE_ENABLED ===
      "true" &&
    db?.name ===
      "/home/nexus/nexusmed-m17/data/backend-home/" +
      ".local/share/nexusmed/test/auth-test.db"
  );
}

async function readMinioDocument(objectKey) {
  const stream = await minioClient.getObject(
    BUCKET,
    objectKey
  );

  const chunks = [];
  let size = 0;

  try {
    for await (const chunk of stream) {
      size += chunk.length;

      if (size > MAX_DOCUMENT_BYTES) {
        throw new Error("M17_DOCUMENT_TOO_LARGE");
      }

      chunks.push(chunk);
    }
  } catch (error) {
    stream.destroy?.();
    throw error;
  }

  return Buffer.concat(chunks);
}

/**
 * M17 staging-only, read-only reconciliation.
 *
 * objectKey must be supplied by trusted server code
 * using its established referral storage key convention.
 *
 * No caller-supplied Fabric verification callback.
 * No caller-supplied ledger response.
 * No production commit capability.
 */
export async function inspectLiveReconciliationM17({
  db,
  referralId,
  objectKey,
} = {}) {
  if (!allowedRuntime(db)) {
    return pending("M17_RUNTIME_REJECTED");
  }

  if (!ID.test(referralId ?? "")) {
    return pending("M17_INVALID_STORAGE_REFERENCE");
  }

  const canonicalObjectKey = `referrals/${referralId}.json`;

  if (
    objectKey !== undefined &&
    objectKey !== canonicalObjectKey
  ) {
    return pending("M17_INVALID_STORAGE_REFERENCE");
  }

  let gateway;
  let network;

  try {
    return await inspectReconciliationEvidenceM17({
      db,
      referralId,

      loadStoredDocument: async () => {
        return readMinioDocument(canonicalObjectKey);
      },

      replayFinality: async expected => {
        // Open the actual staging Gateway only after
        // local durable and MinIO checks have passed.
        gateway = await createJournalGatewayV3();

        network = await gateway.getNetwork(
          "referralchannel"
        );

        return replayFabricFinalityM17({
          network,
          expected,
          startBlock: 0,
          timeoutMs: 15000,
          maxBlocks: 1000,
        });
      },

      readLedger: async id => {
        if (!network) {
          throw new Error("M17_NETWORK_UNAVAILABLE");
        }

        const contract = network.getContract(
          "rujukan"
        );

        const response =
          await contract.evaluateTransaction(
            "GetReferral",
            id
          );

        return JSON.parse(
          Buffer.from(response).toString("utf8")
        );
      },
    });
  } catch {
    return pending("M17_LIVE_EVIDENCE_UNAVAILABLE");
  } finally {
    if (gateway) {
      try {
        await gateway.disconnect();
      } catch {
        // A disconnect error never authorizes commit.
      }
    }
  }
}
