/**
 * M17 staging-only Hyperledger Fabric Gateway factory.
 *
 * Disabled by default. No migrations, auto-retries,
 * submissions, or registry commits are performed here.
 */

import fs from "node:fs/promises";
import path from "node:path";
import fabricNetwork from "fabric-network";

const { Gateway, Wallets } = fabricNetwork;

const BASE = "/home/nexus/nexusmed-m17";
const STAGING_HOME = `${BASE}/data/backend-home`;
const PROFILE = `${BASE}/data/fabric/gateway/connection-org1.json`;
const MSP = `${BASE}/data/fabric/organizations/peerOrganizations/org1.example.com/users/User1@org1.example.com/msp`;

const EXPECTED = {
  "peer0.org1.example.com": "grpcs://127.0.0.1:27051",
  "peer0.org2.example.com": "grpcs://127.0.0.1:29051",
  "orderer.example.com": "grpcs://127.0.0.1:27050",
};

function assertStagingRuntime() {
  if (
    process.env.NEXUSMED_M17_STAGING_GATEWAY_ENABLED !== "true" ||
    process.env.WSL_DISTRO_NAME !== "NEXUSMED-M17" ||
    process.env.HOME !== STAGING_HOME
  ) {
    throw new Error("M17_STAGING_GATEWAY_DISABLED");
  }
}

async function singleFile(directory) {
  const files = (await fs.readdir(directory))
    .filter(name => !name.startsWith("."));

  if (files.length !== 1) {
    throw new Error("M17_IDENTITY_FILE_COUNT_INVALID");
  }

  const file = path.join(directory, files[0]);
  const stat = await fs.lstat(file);

  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error("M17_IDENTITY_FILE_INVALID");
  }

  return file;
}

function assertProfile(profile) {
  if (
    profile.name !== "nexusmed-m17-staging" ||
    profile.organizations?.Org1?.mspid !== "Org1MSP" ||
    profile.organizations?.Org2?.mspid !== "Org2MSP"
  ) {
    throw new Error("M17_PROFILE_INVALID");
  }

  const endpoints = {
    ...profile.peers,
    ...profile.orderers,
  };

  if (
    Object.keys(endpoints).length !== 3 ||
    Object.keys(EXPECTED).some(
      name => endpoints[name]?.url !== EXPECTED[name]
    )
  ) {
    throw new Error("M17_PROFILE_ENDPOINT_MISMATCH");
  }

  for (const config of Object.values(endpoints)) {
    if (
      !config.tlsCACerts ||
      config.grpcOptions?.["ssl-target-name-override"] !== "localhost"
    ) {
      throw new Error("M17_PROFILE_TLS_INVALID");
    }
  }
}

export async function createJournalGatewayV3() {
  // This check precedes all credential and network access.
  assertStagingRuntime();

  const profile = JSON.parse(
    await fs.readFile(PROFILE, "utf8")
  );

  assertProfile(profile);

  const certFile = await singleFile(
    path.join(MSP, "signcerts")
  );

  const keyFile = await singleFile(
    path.join(MSP, "keystore")
  );

  const certificate = await fs.readFile(certFile, "utf8");
  const privateKey = await fs.readFile(keyFile, "utf8");

  const wallet = await Wallets.newInMemoryWallet();

  await wallet.put("m17-org1", {
    credentials: { certificate, privateKey },
    mspId: "Org1MSP",
    type: "X.509",
  });

  const gateway = new Gateway();

  try {
    await gateway.connect(profile, {
      wallet,
      identity: "m17-org1",
      discovery: {
        enabled: false,
        asLocalhost: true,
      },
    });

    return gateway;
  } catch {
    try {
      gateway.disconnect();
    } catch {}

    throw new Error("M17_GATEWAY_CONNECTION_FAILED");
  }
}
