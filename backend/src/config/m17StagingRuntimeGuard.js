import { join } from "node:path";
import { userInfo } from "node:os";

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

export const UBUNTU_M17_HOME =
  "/home/nexusmed-staging";

export const UBUNTU_M17_DB = join(
  UBUNTU_M17_HOME,
  ".local/share/nexusmed/test/auth-test.db"
);

/**
 * Ubuntu staging host identity.
 *
 * Independent of environment flags so a misconfigured
 * gateway or real-submit flag cannot bypass HTTP denial.
 */
export function isUbuntuM17HostRuntime(
  identity = {
    username: userInfo().username,
    uid: process.getuid?.(),
  }
) {
  return (
    identity?.username === "nexusmed-staging" &&
    Number.isInteger(identity?.uid) &&
    identity.uid > 0
  );
}

export function isUbuntuM17DatabaseRuntime(
  env = process.env,
  identity = {
    username: userInfo().username,
    uid: process.getuid?.(),
  }
) {
  return (
    env.NODE_ENV === "staging" &&
    env.WSL_DISTRO_NAME === "Ubuntu-24.04" &&
    env.HOME === UBUNTU_M17_HOME &&
    isUbuntuM17HostRuntime(identity) &&
    env.NEXUSMED_M17_STAGING_DATABASE_ENABLED === "true" &&
    env.NEXUSMED_M17_STAGING_GATEWAY_ENABLED !== "true" &&
    env.NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED !== "true"
  );
}

export function isM17DatabaseRuntime(
  env = process.env
) {
  if (isLegacyM17DatabaseRuntime(env)) {
    return true;
  }

  return isUbuntuM17DatabaseRuntime(env);
}
