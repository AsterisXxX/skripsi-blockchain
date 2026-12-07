import fs from "node:fs/promises";
import path from "node:path";
import { userInfo } from "node:os";
import fabricNetwork from "fabric-network";

import {
  assertUbuntuM17GatewayReadPolicy,
  UBUNTU_M17_ENDPOINTS,
} from "../config/m17UbuntuGatewayReadPolicy.js";

import {
  readUbuntuM17Referral,
} from "./m17UbuntuReadOnlyAdapter.js";

const { Gateway, Wallets } = fabricNetwork;

const ROOT =
  "/home/nexusmed-staging/data/fabric/organizations";

const ORG =
  "org1.m17-isolated.example.com";

const PEER =
  "peer0.org1.m17-isolated.example.com";

const MSP = path.join(
  ROOT,
  "peerOrganizations",
  ORG,
  "users",
  `User1@${ORG}`,
  "msp",
);

const TLS_CA = path.join(
  ROOT,
  "peerOrganizations",
  ORG,
  "peers",
  PEER,
  "tls",
  "ca.crt",
);

function assertRuntime() {
  const identity = {
    username: userInfo().username,
    uid: process.getuid(),
  };

  assertUbuntuM17GatewayReadPolicy(
    process.env,
    identity,
  );
}

async function readSingleRegularFile(directory) {
  const entries = await fs.readdir(directory, {
    withFileTypes: true,
  });

  if (
    entries.length !== 1 ||
    !entries[0].isFile()
  ) {
    throw new Error("M17_READ_IDENTITY_FILE_INVALID");
  }

  const file = path.join(
    directory,
    entries[0].name,
  );

  const stat = await fs.lstat(file);

  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error("M17_READ_IDENTITY_FILE_INVALID");
  }

  return fs.readFile(file, "utf8");
}

/**
 * Fixed connection profile for the isolated Org1 peer.
 *
 * No discovery, orderer, or transaction-submission
 * endpoint is configured.
 */
export function buildUbuntuM17ReadProfile(tlsCaPem) {
  if (
    typeof tlsCaPem !== "string" ||
    !tlsCaPem.includes("-----BEGIN CERTIFICATE-----")
  ) {
    throw new Error("M17_READ_TLS_CA_INVALID");
  }

  return {
    name: "nexusmed-m17-ubuntu-readonly",
    version: "1.0.0",
    client: {
      organization: "Org1",
    },
    organizations: {
      Org1: {
        mspid: "Org1MSP",
        peers: [PEER],
      },
    },
    peers: {
      [PEER]: {
        url: UBUNTU_M17_ENDPOINTS.org1,
        tlsCACerts: {
          pem: tlsCaPem,
        },
        grpcOptions: {
          "ssl-target-name-override": PEER,
          "grpc.default_authority": PEER,
        },
      },
    },
    channels: {
      referralchannel: {
        peers: {
          [PEER]: {
            endorsingPeer: true,
            chaincodeQuery: true,
            ledgerQuery: true,
            eventSource: false,
          },
        },
      },
    },
  };
}

/**
 * One guarded read operation.
 *
 * Does not return the Gateway or expose a submit API.
 * Does not retry or resubmit transactions.
 */
export async function queryUbuntuM17Referral(referralId) {
  // Must be checked before credential access.
  assertRuntime();

  const [certificate, privateKey, tlsCaPem] =
    await Promise.all([
      readSingleRegularFile(
        path.join(MSP, "signcerts"),
      ),
      readSingleRegularFile(
        path.join(MSP, "keystore"),
      ),
      fs.readFile(TLS_CA, "utf8"),
    ]);

  const profile = buildUbuntuM17ReadProfile(tlsCaPem);
  const wallet = await Wallets.newInMemoryWallet();

  await wallet.put("m17-org1-readonly", {
    credentials: {
      certificate,
      privateKey,
    },
    mspId: "Org1MSP",
    type: "X.509",
  });

  const gateway = new Gateway();

  try {
    await gateway.connect(profile, {
      wallet,
      identity: "m17-org1-readonly",
      discovery: {
        enabled: false,
        asLocalhost: false,
      },
    });

    return await readUbuntuM17Referral({
      gateway,
      referralId,
    });
  } finally {
    gateway.disconnect();
  }
}
