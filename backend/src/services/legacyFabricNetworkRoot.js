import path from "node:path";

export function resolveLegacyFabricNetworkRoot({
  serviceDirectory,
  configuredRoot,
}) {
  if (
    typeof serviceDirectory !== "string" ||
    !path.isAbsolute(serviceDirectory)
  ) {
    throw new Error("INVALID_LEGACY_FABRIC_SERVICE_DIRECTORY");
  }

  if (configuredRoot === undefined) {
    return path.resolve(
      serviceDirectory,
      "../../../fabric-samples/test-network"
    );
  }

  if (
    typeof configuredRoot !== "string" ||
    !path.isAbsolute(configuredRoot) ||
    path.normalize(configuredRoot) !== configuredRoot
  ) {
    throw new Error("INVALID_LEGACY_FABRIC_NETWORK_ROOT");
  }

  return configuredRoot;
}
