/**
 * M17 Ubuntu staging: read-only Gateway configuration policy.
 *
 * No Fabric connection, filesystem access, credential loading,
 * database writes, or transaction submission.
 *
 * This policy must not authorize HTTP real submission.
 */

export const UBUNTU_M17_ENDPOINTS = Object.freeze({
  orderer: "grpcs://127.0.0.1:37050",
  org1: "grpcs://127.0.0.1:37051",
  org2: "grpcs://127.0.0.1:39051",
});

export function assertUbuntuM17GatewayReadPolicy(
  env = process.env,
  identity = {},
) {
  const required = {
    NODE_ENV: "staging",
    WSL_DISTRO_NAME: "Ubuntu-24.04",
    HOME: "/home/nexusmed-staging",
    NEXUSMED_M17_STAGING_DATABASE_ENABLED: "true",
    NEXUSMED_M17_STAGING_GATEWAY_ENABLED: "false",
    NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED: "false",
    NEXUSMED_M17_READONLY_GATEWAY_ENABLED: "true",
    NEXUSMED_FABRIC_JOURNAL_MODE: "disabled",
  };

  for (const [key, expected] of Object.entries(required)) {
    if (env[key] !== expected) {
      throw new Error("M17_UBUNTU_READONLY_GATE_REJECTED");
    }
  }

  if (
    identity.username !== "nexusmed-staging" ||
    identity.uid !== 1001
  ) {
    throw new Error("M17_UBUNTU_IDENTITY_REJECTED");
  }

  return UBUNTU_M17_ENDPOINTS;
}
