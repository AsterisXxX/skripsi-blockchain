import { join } from "node:path";

export const LEGACY_M17_HOME =
  "/home/nexus/nexusmed-m17/data/backend-home";

export const LEGACY_M17_DB = join(
  LEGACY_M17_HOME,
  ".local/share/nexusmed/test/auth-test.db"
);

export function isLegacyM17DatabaseRuntime(
  env = process.env
) {
  return (
    env.NODE_ENV === "staging" &&
    env.WSL_DISTRO_NAME === "NEXUSMED-M17" &&
    env.HOME === LEGACY_M17_HOME &&
    env.NEXUSMED_M17_STAGING_DATABASE_ENABLED === "true"
  );
}

export function isLegacyM17GatewayRuntime(
  env = process.env
) {
  return (
    isLegacyM17DatabaseRuntime(env) &&
    env.NEXUSMED_M17_STAGING_GATEWAY_ENABLED === "true"
  );
}

export function isLegacyM17LiveRuntime(
  db,
  {
    env = process.env,
    requireJournalDisabled = false,
  } = {}
) {
  return (
    isLegacyM17GatewayRuntime(env) &&
    db?.name === LEGACY_M17_DB &&
    (
      !requireJournalDisabled ||
      env.NEXUSMED_FABRIC_JOURNAL_MODE === "disabled"
    )
  );
}
