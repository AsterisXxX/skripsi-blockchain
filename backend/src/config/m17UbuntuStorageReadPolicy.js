/**
 * M17 Ubuntu isolated MinIO read configuration.
 *
 * Pure policy only.
 * No client construction, network, filesystem,
 * credential disclosure, storage mutation or Fabric.
 */

import {
  assertUbuntuM17GatewayReadPolicy,
} from "./m17UbuntuGatewayReadPolicy.js";

import {
  assertM17MinioConfig,
} from "./m17MinioConfigPolicy.js";

export const UBUNTU_M17_STORAGE = Object.freeze({
  endpoint: "127.0.0.1",
  port: 19090,
  bucket: "nexusmed-m17-synthetic",
  useSSL: false,
});

export function assertUbuntuM17StorageReadPolicy(
  env = process.env,
  identity = {},
) {
  // Reuse the mandatory Ubuntu read-only runtime boundary.
  assertUbuntuM17GatewayReadPolicy(env, identity);

  // Reuse the existing staging MinIO validation.
  assertM17MinioConfig(env);

  if (
    env.MINIO_ENDPOINT !== UBUNTU_M17_STORAGE.endpoint ||
    env.MINIO_PORT !== String(UBUNTU_M17_STORAGE.port) ||
    env.MINIO_BUCKET !== UBUNTU_M17_STORAGE.bucket ||
    env.MINIO_USE_SSL !== "false"
  ) {
    throw new Error(
      "M17_UBUNTU_STORAGE_ISOLATION_REJECTED"
    );
  }

  return Object.freeze({
    ...UBUNTU_M17_STORAGE,
    allowFabricSubmit: false,
    allowFabricRetry: false,
    allowRegistryCommit: false,
  });
}
