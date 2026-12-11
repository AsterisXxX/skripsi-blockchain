/**
 * Bounded, read-only Fabric transaction discovery.
 * No Fabric submit, MinIO operation, or SQLite mutation.
 *
 * Only accepts complete ledger scans within MAX_BLOCKS.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveLegacyFabricNetworkRoot } from "./legacyFabricNetworkRoot.js";
import { createRequire } from "node:module";
import fabricNetwork from "fabric-network";

const require = createRequire(import.meta.url);
const { BlockDecoder } = require("fabric-common");
const protos = require("fabric-protos");
const { Gateway, Wallets } = fabricNetwork;

const CHANNEL = "referralchannel";
const CHAINCODE = "rujukan";
const MAX_BLOCKS = 64;

const here = path.dirname(fileURLToPath(import.meta.url));
const root = resolveLegacyFabricNetworkRoot({
  serviceDirectory: here,
  configuredRoot: process.env.NEXUSMED_LEGACY_FABRIC_NETWORK_ROOT,
});

const org = path.join(
  root,
  "organizations/peerOrganizations/org1.example.com"
);

const toText = value =>
  Buffer.isBuffer(value)
    ? value.toString("utf8")
    : value instanceof Uint8Array
      ? Buffer.from(value).toString("utf8")
      : typeof value === "string" ? value : "";

async function onlyFile(directory) {
  const entries = await fs.readdir(directory, {
    withFileTypes: true,
  });

  const files = entries.filter(
    x => x.isFile() && !x.name.startsWith(".")
  );

  if (files.length !== 1) {
    throw new Error("FABRIC_IDENTITY_INVALID");
  }

  return path.join(directory, files[0].name);
}

async function connectReadGateway() {
  const profile = JSON.parse(
    await fs.readFile(
      path.join(org, "connection-org1.json"),
      "utf8"
    )
  );

  const msp = path.join(
    org,
    "users/Admin@org1.example.com/msp"
  );

  const certificate = await fs.readFile(
    await onlyFile(path.join(msp, "signcerts")),
    "utf8"
  );

  const privateKey = await fs.readFile(
    await onlyFile(path.join(msp, "keystore")),
    "utf8"
  );

  const wallet = await Wallets.newInMemoryWallet();

  await wallet.put("legacy-read-only", {
    credentials: { certificate, privateKey },
    mspId: "Org1MSP",
    type: "X.509",
  });

  const gateway = new Gateway();

  await gateway.connect(profile, {
    wallet,
    identity: "legacy-read-only",
    discovery: {
      enabled: true,
      asLocalhost: true,
    },
  });

  return gateway;
}

export async function discoverVerifiedLegacyTx({
  referralId,
  documentHash,
}) {
  if (
    typeof referralId !== "string" ||
    !/^[A-Za-z0-9_-]{1,80}$/.test(referralId) ||
    typeof documentHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(documentHash)
  ) {
    throw new Error("DISCOVERY_INPUT_INVALID");
  }

  const gateway = await connectReadGateway();

  try {
    const network = await gateway.getNetwork(CHANNEL);
    const qscc = network.getContract("qscc");

    const info = protos.common.BlockchainInfo.decode(
      await qscc.evaluateTransaction(
        "GetChainInfo",
        CHANNEL
      )
    );

    const height = Number(String(info.height));

    if (
      !Number.isSafeInteger(height) ||
      height < 1 ||
      height > MAX_BLOCKS
    ) {
      throw new Error("DISCOVERY_WINDOW_INCOMPLETE");
    }

    const matches = [];

    for (let blockNumber = 0; blockNumber < height; blockNumber++) {
      const raw = await qscc.evaluateTransaction(
        "GetBlockByNumber",
        CHANNEL,
        String(blockNumber)
      );

      const block = BlockDecoder.decode(raw);
      const entries = block?.data?.data;
      const filter = block?.metadata?.metadata?.[2];

      if (!Array.isArray(entries)) {
        throw new Error("BLOCK_DATA_INVALID");
      }

      const codes =
        Buffer.isBuffer(filter) ||
        filter instanceof Uint8Array ||
        Array.isArray(filter)
          ? Array.from(filter)
          : null;

      if (!codes || codes.length !== entries.length) {
        throw new Error("BLOCK_VALIDATION_INVALID");
      }

      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const header =
          entry?.payload?.header?.channel_header;
        const actions = entry?.payload?.data?.actions;

        if (
          header?.channel_id !== CHANNEL ||
          !Array.isArray(actions) ||
          actions.length !== 1
        ) {
          continue;
        }

        const spec = actions[0]?.payload
          ?.chaincode_proposal_payload
          ?.input?.chaincode_spec;

        const args = spec?.input?.args;

        if (
          spec?.chaincode_id?.name !== CHAINCODE ||
          !Array.isArray(args) ||
          args.length !== 6 ||
          toText(args[0]) !== "CreateReferral" ||
          toText(args[1]) !== referralId
        ) {
          continue;
        }

        // A conflicting or invalid transaction for the
        // same referral requires manual investigation.
        if (
          codes[i] !== 0 ||
          toText(args[4]) !== documentHash ||
          !/^[a-fA-F0-9]{64}$/.test(header.tx_id ?? "")
        ) {
          throw new Error("DISCOVERY_CONFLICTING_TRANSACTION");
        }

        matches.push({
          transactionId: header.tx_id,
          blockNumber,
        });
      }
    }

    if (matches.length !== 1) {
      throw new Error("DISCOVERY_NOT_UNIQUE");
    }

    const ledger = JSON.parse(
      (
        await network
          .getContract(CHAINCODE)
          .evaluateTransaction("GetReferral", referralId)
      ).toString()
    );

    if (
      ledger.referralId !== referralId ||
      ledger.recordHash !== documentHash
    ) {
      throw new Error("DISCOVERY_LEDGER_MISMATCH");
    }

    return {
      referralId,
      documentHash,
      transactionId: matches[0].transactionId,
      blockNumber: matches[0].blockNumber,
      channel: CHANNEL,
      chaincode: CHAINCODE,
      functionName: "CreateReferral",
      validationCode: 0,
      matchCount: 1,
      scannedBlocks: height,
    };
  } finally {
    gateway.disconnect();
  }
}
