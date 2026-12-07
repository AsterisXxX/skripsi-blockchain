/**
 * IC-10C: fail-closed MinIO configuration for M17 staging.
 *
 * Pure validation only. No credentials are printed,
 * no network access, and no storage operations.
 */

export function assertM17MinioConfig(env = process.env) {
  if (env.NODE_ENV !== "staging") {
    return;
  }

  const required = [
    "MINIO_ENDPOINT",
    "MINIO_PORT",
    "MINIO_BUCKET",
    "MINIO_ACCESS_KEY",
    "MINIO_SECRET_KEY",
    "MINIO_USE_SSL",
  ];

  for (const key of required) {
    if (
      typeof env[key] !== "string" ||
      !env[key].trim()
    ) {
      throw new Error(
        "M17_MINIO_EXPLICIT_CONFIGURATION_REQUIRED"
      );
    }
  }

  const endpoint = env.MINIO_ENDPOINT.trim();
  const portText = env.MINIO_PORT.trim();
  const port = Number(portText);

  if (
    endpoint !== "127.0.0.1" ||
    !/^[0-9]+$/.test(portText) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    port === 9000
  ) {
    throw new Error(
      "M17_MINIO_ENDPOINT_REJECTED"
    );
  }

  if (
    !["true", "false"].includes(
      env.MINIO_USE_SSL.trim()
    )
  ) {
    throw new Error(
      "M17_MINIO_SSL_CONFIGURATION_INVALID"
    );
  }
}
