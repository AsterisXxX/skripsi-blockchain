import {
  isUbuntuM17DatabaseRuntime,
} from "../config/m17StagingRuntimeGuard.js";

/**
 * Key registration is disabled by default.
 *
 * Production/test retain their existing opt-in.
 * Ubuntu M17 staging requires a second explicit opt-in
 * and the isolated runtime identity/database boundary.
 */
export function isKeyRegistrationEnabled(env = process.env) {
  if (
    ["production", "test"].includes(env.NODE_ENV)
  ) {
    return env.NEXUSMED_KEY_REGISTRATION_ENABLED === "true";
  }

  if (env.NODE_ENV !== "staging") {
    return false;
  }

  return (
    env.NEXUSMED_KEY_REGISTRATION_ENABLED === "true" &&
    env.NEXUSMED_M17_STAGING_KEY_REGISTRATION_ENABLED === "true" &&
    isUbuntuM17DatabaseRuntime(env)
  );
}
